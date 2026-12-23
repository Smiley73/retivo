// CloudFront distribution, the optional WAF web ACL, and the CloudFront Functions (security headers, SPA
// rewrite, viewer address for the API, dev viewer IP gate). WAFv2 for CLOUDFRONT scope must live in us-east-1.

import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { ipv4CidrToRule, viewerAddressProof } from "./config-helpers.mjs";
import {
  apiViewerRequestCode,
  gatedSpaRouterCode,
  securityHeadersCode,
  spaRouterCode,
} from "./edge-functions.mjs";

interface CloudFrontOpts {
  readonly namePrefix: string;
  /** Host for the `/api/*` origin: the API custom domain when set, else the execute-api invoke host. */
  readonly apiOriginUrl: pulumi.Output<string>;
  readonly spaBucketRegionalDomainName: pulumi.Output<string>;
  readonly spaOriginAccessControlId: pulumi.Output<string>;
  /** Attached as `X-Origin-Verify` on every request to the API origin, which EdgeAuthMiddleware enforces. */
  readonly edgeSharedSecret: pulumi.Output<string>;
  readonly aliasDomain?: string;
  readonly acmCertificateArn?: pulumi.Output<string>;
  /**
   * Provision the WAF web ACL: managed CommonRuleSet and IP reputation list, a 2000 req / 5 min per-IP block rule, a
   * block on oversized bodies off the sync push path and a per-IP limit on oversized pushes.
   */
  readonly enableWaf: boolean;
  /** Dev-only normalised `a.b.c.d/nn` allowlist; non-empty gates the SPA router and `/api/*` and turns IPv6 off. */
  readonly edgeAllowedIps: ReadonlyArray<string>;
  /** Assistant bridge port; set adds one `connect-src ws://127.0.0.1:<port>` CSP entry, unset leaves the function unchanged. */
  readonly assistantBridgePort?: number;
}

// US-only by product decision (USD-only figures, US tax rules), kept out of stack config so
// changing it goes through review.
const GEO_ALLOWLIST: ReadonlyArray<string> = ["US"];

// The one path with the API's larger body limit (`apps/api/src/common/body-limits.ts`), as the web client sends it.
const SYNC_PUSH_PATH = "/api/v1/sync/push";
// How much of a body the firewall reads. The largest non-push request the API's field caps allow must fit, counted at
// one byte per character (`scripts/test/waf-body-rules-contract.test.mjs`).
const BODY_INSPECTION_KB = 64;
const BODY_INSPECTION_BYTES = BODY_INSPECTION_KB * 1024;
// A household's daily quota of 10,000 mutations is 100 full pushes of 100; three times that leaves room for retries
// and several devices behind one address. Editing one aggregate sends one push per save, over the inspection size only
// when its payload is near the API's 64 KB cap.
const OVERSIZED_PUSH_LIMIT = 300;
// The longest window AWS offers: it allows the same burst at the lowest sustained rate.
const OVERSIZED_PUSH_WINDOW_SEC = 600;

// `MATCH` carries the rule: WAF compares only the part it read, which is never larger than the inspection size.
const oversizedBody = {
  sizeConstraintStatement: {
    fieldToMatch: { body: { oversizeHandling: "MATCH" } },
    comparisonOperator: "GT",
    size: BODY_INSPECTION_BYTES,
    textTransformations: [{ priority: 0, type: "NONE" }],
  },
};
// Exact and untransformed, so every other spelling of the path falls under the block rule.
const syncPushPath = {
  byteMatchStatement: {
    fieldToMatch: { uriPath: {} },
    positionalConstraint: "EXACTLY",
    searchString: SYNC_PUSH_PATH,
    textTransformations: [{ priority: 0, type: "NONE" }],
  },
};

// Custom codes with no body: a default block is a 403 with CloudFront's HTML page, which the sync client would show as
// its error.
const bodySizeRules: aws.types.input.wafv2.WebAclRule[] = [
  {
    name: "OversizedBody",
    priority: 4,
    statement: {
      andStatement: {
        statements: [oversizedBody, { notStatement: { statement: syncPushPath } }],
      },
    },
    action: { block: { customResponse: { responseCode: 413 } } },
    visibilityConfig: {
      cloudwatchMetricsEnabled: true,
      metricName: "oversized-body",
      sampledRequestsEnabled: true,
    },
  },
  {
    name: "OversizedPushRateLimit",
    priority: 5,
    statement: {
      rateBasedStatement: {
        limit: OVERSIZED_PUSH_LIMIT,
        aggregateKeyType: "IP",
        evaluationWindowSec: OVERSIZED_PUSH_WINDOW_SEC,
        scopeDownStatement: {
          andStatement: { statements: [oversizedBody, syncPushPath] },
        },
      },
    },
    action: { block: { customResponse: { responseCode: 429 } } },
    visibilityConfig: {
      cloudwatchMetricsEnabled: true,
      metricName: "oversized-push-rate-limit",
      sampledRequestsEnabled: true,
    },
  },
];

export interface Edge {
  readonly distribution: aws.cloudfront.Distribution;
  /** Present only when `enableWaf` is true; undefined when WAF is skipped. */
  readonly webAcl?: aws.wafv2.WebAcl;
}

// WAFv2 and ACM for CLOUDFRONT scope must be created in us-east-1, whatever the stack's region.
const usEast1 = new aws.Provider("aws-us-east-1", {
  region: "us-east-1",
  defaultTags: {
    tags: { App: "retivo", Stack: pulumi.getStack() },
  },
});

export function createEdge(opts: CloudFrontOpts): Edge {
  const {
    namePrefix,
    apiOriginUrl,
    spaBucketRegionalDomainName,
    spaOriginAccessControlId,
    edgeSharedSecret,
    aliasDomain,
    acmCertificateArn,
    enableWaf,
    edgeAllowedIps,
    assistantBridgePort,
  } = opts;

  // The SPA router and the allowlist rules are generated here, before any `new aws.*`, so a malformed allowlist
  // fails the preview. The `/api/*` source embeds a value derived from the secret, so it is built in an `apply`
  // (still secret); an oversized allowlist throws there, before the function is created.
  const gated = edgeAllowedIps.length > 0;
  const gateRules = edgeAllowedIps.map(ipv4CidrToRule);
  const spaRouterSource = gated
    ? gatedSpaRouterCode(gateRules)
    : spaRouterCode();
  const apiViewerRequestSource = edgeSharedSecret.apply((secret) =>
    apiViewerRequestCode(viewerAddressProof(secret), gateRules),
  );
  const securityHeadersSource = securityHeadersCode(assistantBridgePort);

  // ---------- WAF web ACL ----------
  const webAcl = enableWaf
    ? new aws.wafv2.WebAcl(
        `${namePrefix}-cloudfront-acl`,
        {
          name: `${namePrefix}-cloudfront-acl`,
          scope: "CLOUDFRONT",
          defaultAction: { allow: {} },
          associationConfig: {
            requestBodies: [
              { cloudfront: { defaultSizeInspectionLimit: `KB_${BODY_INSPECTION_KB}` } },
            ],
          },
          visibilityConfig: {
            cloudwatchMetricsEnabled: true,
            metricName: `${namePrefix}-cloudfront-acl`,
            sampledRequestsEnabled: true,
          },
          rules: [
            {
              name: "AWS-CommonRuleSet",
              priority: 1,
              overrideAction: { none: {} },
              statement: {
                managedRuleGroupStatement: {
                  name: "AWSManagedRulesCommonRuleSet",
                  vendorName: "AWS",
                  // SizeRestrictions_BODY blocks above 8 KB and cannot exempt a path, which would refuse sync
                  // pushes, so it only counts; `bodySizeRules` and the API's body limits bound the size.
                  ruleActionOverrides: [
                    {
                      name: "SizeRestrictions_BODY",
                      actionToUse: { count: {} },
                    },
                  ],
                },
              },
              visibilityConfig: {
                cloudwatchMetricsEnabled: true,
                metricName: "common-rule-set",
                sampledRequestsEnabled: true,
              },
            },
            {
              name: "IPRateLimit",
              priority: 2,
              statement: {
                rateBasedStatement: {
                  limit: 2000,
                  aggregateKeyType: "IP",
                  evaluationWindowSec: 300,
                },
              },
              action: { block: {} },
              visibilityConfig: {
                cloudwatchMetricsEnabled: true,
                metricName: `${namePrefix}-rate-limit`,
                sampledRequestsEnabled: true,
              },
            },
            {
              name: "AWS-AmazonIpReputationList",
              priority: 3,
              overrideAction: { none: {} },
              statement: {
                managedRuleGroupStatement: {
                  name: "AWSManagedRulesAmazonIpReputationList",
                  vendorName: "AWS",
                },
              },
              visibilityConfig: {
                cloudwatchMetricsEnabled: true,
                metricName: "ip-reputation-list",
                sampledRequestsEnabled: true,
              },
            },
            ...bodySizeRules,
          ],
        },
        { provider: usEast1 },
      )
    : undefined;

  // ---------- CloudFront Function for security headers ----------
  const securityHeadersFn = new aws.cloudfront.Function(
    `${namePrefix}-security-headers`,
    {
      name: `${namePrefix}-security-headers`,
      runtime: "cloudfront-js-2.0",
      code: securityHeadersSource,
      comment: "Append strict security headers",
    },
    { provider: usEast1 },
  );

  // ---------- CloudFront Function for SPA routing fallback ----------
  // With the IP gate on, the same function (same name, an in-place update) checks the allowlist first:
  // CloudFront allows one function per event type per behavior.
  const spaRouterFn = new aws.cloudfront.Function(
    `${namePrefix}-spa-router`,
    {
      name: `${namePrefix}-spa-router`,
      runtime: "cloudfront-js-2.0",
      code: spaRouterSource,
      comment: gated
        ? "Viewer IP allowlist + rewrite SPA routes to /index.html (viewer-request)"
        : "Rewrite SPA routes to /index.html (viewer-request)",
    },
    { provider: usEast1 },
  );

  // ---------- CloudFront Function for /api/* (viewer address and signal; the dev IP gate too when on) ----------
  const apiViewerRequestFn = new aws.cloudfront.Function(
    `${namePrefix}-api-viewer-request`,
    {
      name: `${namePrefix}-api-viewer-request`,
      runtime: "cloudfront-js-2.0",
      code: apiViewerRequestSource,
      comment: gated
        ? "Viewer IP allowlist + viewer address headers for /api/* (viewer-request)"
        : "Viewer address headers for /api/* (viewer-request)",
    },
    { provider: usEast1 },
  );

  // ---------- Origin: API Gateway (custom domain when configured) ----------
  const apiHost = apiOriginUrl.apply((url) =>
    url.replace(/^https?:\/\//, "").replace(/\/$/, ""),
  );

  const distribution = new aws.cloudfront.Distribution(
    `${namePrefix}-cdn`,
    {
      enabled: true,
      // The allowlist is IPv4-only; dns.ts skips the AAAA alias for the same reason.
      isIpv6Enabled: !gated,
      comment: `${namePrefix} api edge`,
      priceClass: "PriceClass_100", // US, Canada, Europe — cheapest tier.
      webAclId: webAcl?.arn,
      aliases: aliasDomain ? [aliasDomain] : [],

      origins: [
        {
          originId: "api-gateway",
          domainName: apiHost,
          customOriginConfig: {
            httpPort: 80,
            httpsPort: 443,
            originProtocolPolicy: "https-only",
            originSslProtocols: ["TLSv1.2"],
          },
          // Header name must avoid CloudFront's reserved X-Edge-*, X-Amz-Cf-* and X-Amzn-* names.
          customHeaders: [
            { name: "X-Origin-Verify", value: edgeSharedSecret },
          ],
        },
        {
          originId: "spa-s3",
          // Regional domain name avoids the legacy global redirect.
          domainName: spaBucketRegionalDomainName,
          originAccessControlId: spaOriginAccessControlId,
          // OAC supersedes OAI, so the OAI is empty.
          s3OriginConfig: { originAccessIdentity: "" },
        },
      ],

      // Cached aggressively; deploys invalidate `/index.html` and Vite content-hashes the assets.
      defaultCacheBehavior: {
        targetOriginId: "spa-s3",
        viewerProtocolPolicy: "redirect-to-https",
        allowedMethods: ["GET", "HEAD"],
        cachedMethods: ["GET", "HEAD"],
        compress: true,
        cachePolicyId: managedCachePolicyId("Managed-CachingOptimized"),
        functionAssociations: [
          {
            eventType: "viewer-request",
            functionArn: spaRouterFn.arn,
          },
          {
            eventType: "viewer-response",
            functionArn: securityHeadersFn.arn,
          },
        ],
      },

      orderedCacheBehaviors: [
        {
          pathPattern: "/api/*",
          targetOriginId: "api-gateway",
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD", "OPTIONS", "POST", "PATCH", "DELETE", "PUT"],
          cachedMethods: ["GET", "HEAD"],
          compress: true,
          cachePolicyId: managedCachePolicyId("Managed-CachingDisabled"),
          originRequestPolicyId: managedOriginRequestPolicyId(
            "Managed-AllViewerExceptHostHeader",
          ),
          functionAssociations: [
            {
              eventType: "viewer-request",
              functionArn: apiViewerRequestFn.arn,
            },
            {
              eventType: "viewer-response",
              functionArn: securityHeadersFn.arn,
            },
          ],
        },
      ],

      // No customErrorResponses: they are distribution-wide and would rewrite real /api/* 4xx
      // responses.

      restrictions: {
        geoRestriction: {
          restrictionType: "whitelist",
          locations: [...GEO_ALLOWLIST],
        },
      },

      viewerCertificate: acmCertificateArn
        ? {
            acmCertificateArn,
            sslSupportMethod: "sni-only",
            minimumProtocolVersion: "TLSv1.2_2021",
          }
        : {
            cloudfrontDefaultCertificate: true,
            // AWS ignores this on the shared *.cloudfront.net certificate; set so it carries over
            // to a custom cert.
            minimumProtocolVersion: "TLSv1.2_2021",
          },
    },
    { provider: usEast1 },
  );

  return { distribution, webAcl };
}

function managedCachePolicyId(name: string): string {
  const map: Record<string, string> = {
    "Managed-CachingDisabled": "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
    "Managed-CachingOptimized": "658327ea-f89d-4fab-a63d-7e88639e58f6",
  };
  const id = map[name];
  if (!id) throw new Error(`Unknown managed cache policy: ${name}`);
  return id;
}

function managedOriginRequestPolicyId(name: string): string {
  const map: Record<string, string> = {
    "Managed-AllViewerExceptHostHeader": "b689b0a8-53d0-40ab-baf2-68738e2966ac",
    "Managed-AllViewer": "216adef6-5c7f-47e4-b989-5492eafa07d3",
  };
  const id = map[name];
  if (!id) throw new Error(`Unknown managed origin-request policy: ${name}`);
  return id;
}
