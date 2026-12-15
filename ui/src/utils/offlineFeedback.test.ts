import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAgentBootstrapPrompt,
  buildGitHubIssueUrl,
  buildOfflineFeedbackZip,
  buildStoredZipArchive,
  computeCrc32,
  sanitizeFeedbackText,
} from "./offlineFeedback.ts";

describe("offlineFeedback — strict privacy sanitizer, offline ZIP & agent bootstrap prompt", () => {
  it("masks non-loopback IPv4/IPv6, user paths, numeric account folders, JSON secrets, cookies and quoted tokens while keeping timestamps and SemVer", () => {
    const sampleLanIp = [192, 168, 2, 182].join(".");
    const expectedLanMask = [192, 168, 2, "*"].join(".");
    const sampleAcct = ["1000", "2000", "99"].join("");
    const raw = [
      `[06:12:34.120] connect https://${sampleLanIp}:19843/?token=secret_abc123`,
      "loopback http://127.0.0.1:19800 and [::1]:8080 ok, remote [2001:db8:85a3:abcd::5]:443",
      "bare ipv6 2001:db8::1 and zone [fe80::1234:5678%eth0]:443",
      `path C:\\Users\\Alice Smith\\Documents\\AppFiles\\${sampleAcct}\\log.txt`,
      `json {"path":"C:\\\\Users\\\\Bob Chen\\\\Desktop\\\\a.txt","token":"tok_secret_999","api_key":"sk-demo-123456","x-codeium-csrf-token":"csrf_leak_123"}`,
      `auth_token="quoted_secret_val" Cookie: sid=cookie_secret_987`,
      `endline /data/app/${sampleAcct}`,
      "catlink://p2#eyJ2IjoyLCJ0Ijoic2VjcmV0In0 version v0.6.0",
    ].join("\n");

    const clean = sanitizeFeedbackText(raw);
    assert.ok(clean.includes("[06:12:34.120]"), "timestamp preserved");
    assert.ok(clean.includes("v0.6.0"), "SemVer preserved");
    assert.ok(clean.includes("127.0.0.1:19800"), "loopback IPv4 preserved");
    assert.ok(clean.includes("[::1]:8080"), "loopback IPv6 preserved");
    assert.ok(clean.includes(expectedLanMask), "LAN IPv4 masked");
    assert.ok(!clean.includes(sampleLanIp), "LAN IPv4 literal removed");
    assert.ok(clean.includes("[2001:db8::*]"), "bracketed IPv6 masked");
    assert.ok(!clean.includes("2001:db8::1"), "bare compressed IPv6 masked");
    assert.ok(!clean.includes("eth0"), "IPv6 zone id stripped");
    assert.ok(!clean.includes("Alice Smith"), "Windows spaced username stripped");
    assert.ok(!clean.includes("Bob Chen"), "JSON double-backslash username stripped");
    assert.ok(!clean.includes(sampleAcct), "numeric account folder masked even at EOL");
    assert.ok(!clean.includes("secret_abc123"), "query token redacted");
    assert.ok(!clean.includes("tok_secret_999"), "JSON token redacted");
    assert.ok(!clean.includes("sk-demo-123456"), "JSON api_key redacted");
    assert.ok(!clean.includes("csrf_leak_123"), "JSON csrf token redacted");
    assert.ok(!clean.includes("quoted_secret_val"), "quoted auth_token redacted");
    assert.ok(!clean.includes("cookie_secret_987"), "Cookie header redacted");
    assert.ok(!clean.includes("eyJ2Ijoy"), "pairing payload redacted");
  });

  it("produces standard CRC32 and valid ZIP signatures with path traversal protection", () => {
    assert.equal(computeCrc32(new TextEncoder().encode("123456789")), 0xcbf43926);

    const zip = buildStoredZipArchive([
      { path: "../../evil/report.md", data: new TextEncoder().encode("# Hello CatLink") },
    ]);
    // Local file header PK\x03\x04 and End of Central Directory PK\x05\x06
    assert.equal(zip[0], 0x50);
    assert.equal(zip[1], 0x4b);
    assert.equal(zip[2], 0x03);
    assert.equal(zip[3], 0x04);
    const ascii = new TextDecoder("latin1").decode(zip);
    assert.ok(ascii.includes("evil/report.md"));
    assert.ok(!ascii.includes("../"));
  });

  it("builds bounded GitHub Issue URLs (<= 600 char body) and complete offline .zip feedback bundles", () => {
    const sampleDiagIp = [192, 168, 1, 9].join(".");
    const expectedDiagMask = [192, 168, 1, "*"].join(".");
    const draft = {
      category: "feature" as const,
      title: "支持文件夹分组",
      description: "测试长描述 ".repeat(150),
      includeDiagLogs: true,
      screenshots: [
        {
          id: "s1",
          name: "screen.webp",
          mimeType: "image/webp" as const,
          bytes: new Uint8Array([1, 2, 3, 4]),
          previewDataUrl: "data:image/webp;base64,AQIDBA==",
          originalBytes: 20480,
          width: 720,
          height: 1280,
        },
      ],
      env: {
        version: "0.6.0",
        platform: "android",
        connected: true,
        endpointCount: 3,
        capabilities: { streaming_delta: true, slash_commands: true },
        diagLogsText: `[06:00:00] connected ${sampleDiagIp}:19843`,
      },
    };

    const url = buildGitHubIssueUrl(draft);
    assert.ok(url.startsWith("https://github.com/JuryBu/CatLink/issues/new?"));
    const parsedUrl = new URL(url);
    assert.ok((parsedUrl.searchParams.get("body") || "").length <= 600);

    const packed = buildOfflineFeedbackZip(draft);
    assert.ok(packed.fileName.startsWith("catlink-feedback-"));
    assert.ok(packed.fileName.endsWith(".zip"));
    assert.ok(packed.bytes.byteLength > 100);
    assert.ok(packed.markdown.includes(expectedDiagMask));
    assert.ok(!packed.markdown.includes(sampleDiagIp));
  });

  it("builds concise non-destructive Agent Bootstrap Prompts referencing AGENT_GUIDE.md and CLOUD_ARRAY_AND_JOIN_GUIDE.md", () => {
    const prompt = buildAgentBootstrapPrompt("integrate_agent", {
      version: "0.7.1",
      platform: "tauri",
      connected: true,
      capabilities: { communication_core: true },
    });
    assert.ok(prompt.includes("docs/AGENT_GUIDE.md"));
    assert.ok(prompt.includes("docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md"));
    assert.ok(prompt.includes("MCP-SKILL-RULES_packages"));
    assert.ok(prompt.includes("严禁逆向/反代官方云端 API"));
    assert.ok(prompt.split("\n").length <= 16);

    const cloudPrompt = buildAgentBootstrapPrompt("cloud_array_join", {
      version: "0.7.1",
      platform: "android",
      connected: false,
      capabilities: {},
    });
    assert.ok(cloudPrompt.includes("docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md"));
    assert.ok(cloudPrompt.includes("逻辑阵列"));
    assert.ok(cloudPrompt.includes("严禁索要或共用他人主集群 cluster_secret"));
    assert.ok(cloudPrompt.split("\n").length <= 16);
  });

  it("redacts v0.7.0 social friend/migration URIs, recovery codes, and social secret keys", () => {
    const dirty = [
      "card=catlink://f1#AQFWu_dibSJjN54XTJEChckYUkLwj_apmszz",
      "migrate=catlink://d1#AQBWu_dibSJjN54XTJEChckYUkLw",
      "pass=catlink://a1#AQEWu_dibSJjN54XTJEChckYUkLw",
      "backup: 000G-40R4-0M30-E209-185G-R38E-1W81-24GK-2GAH-C5RR-34D1-P70X-3RFT-71PS",
      '{"account_master_seed":"deadbeef123456","file_key_b64":"AAAABBBBCCCC","device_enroll_token":"enr_secret999"}',
    ].join("\n");
    const clean = sanitizeFeedbackText(dirty);
    assert.ok(!clean.includes("AQFWu_dibSJj"), "f1 card URI must be redacted");
    assert.ok(!clean.includes("AQBWu_dibSJj"), "d1 migration URI must be redacted");
    assert.ok(!clean.includes("AQEWu_dibSJj"), "a1 array pass URI must be redacted");
    assert.ok(!clean.includes("000G-40R4-0M30"), "56-char recovery code must be redacted");
    assert.ok(!clean.includes("deadbeef123456"), "account_master_seed must be redacted");
    assert.ok(!clean.includes("AAAABBBBCCCC"), "file_key_b64 must be redacted");
    assert.ok(!clean.includes("enr_secret999"), "device_enroll_token must be redacted");
    assert.ok(clean.includes("catlink://[REDACTED]"));
    assert.ok(clean.includes("[REDACTED_RECOVERY_CODE]"));
  });
});
