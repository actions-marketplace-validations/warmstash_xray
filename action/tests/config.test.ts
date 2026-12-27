import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertHttpsUrl, presetGroups, resolveCollectorGroups } from "../src/config";

describe("config presets & collector groups", () => {
  it("resolves all four presets cleanly", () => {
    assert.deepEqual(presetGroups("minimal"), ["system"]);
    assert.deepEqual(presetGroups("lite"), ["system", "placement", "github"]);
    assert.deepEqual(presetGroups("standard"), [
      "system",
      "placement",
      "github",
      "processes",
      "network",
      "workspace",
    ]);
    assert.deepEqual(presetGroups("deep"), [
      "system",
      "placement",
      "github",
      "processes",
      "network",
      "workspace",
      "tools",
    ]);
  });

  it("applies delta tokens onto presets and protects system", () => {
    assert.deepEqual(
      resolveCollectorGroups("standard", "+tools,-workspace,-system"),
      ["system", "placement", "github", "processes", "network", "tools"],
    );
    assert.deepEqual(resolveCollectorGroups("minimal", "+placement,+github"), [
      "system",
      "placement",
      "github",
    ]);
  });

  it("accepts explicit bare lists and always retains system", () => {
    assert.deepEqual(resolveCollectorGroups("standard", "placement, github"), [
      "system",
      "placement",
      "github",
    ]);
  });

  it("fails open to preset on mixed delta+bare or unknown group tokens", () => {
    assert.deepEqual(
      resolveCollectorGroups("lite", "placement,+tools"),
      presetGroups("lite"),
    );
    assert.deepEqual(
      resolveCollectorGroups("standard", "+nonexistent"),
      presetGroups("standard"),
    );
  });
});

describe("assertHttpsUrl", () => {
  it("enforces HTTPS or loopback by default", () => {
    for (const url of [
      "https://results-receiver.actions.githubusercontent.com/",
      "http://localhost:8080/",
      "http://127.0.0.1:49193/",
      "http://127.0.0.2:49193/",
      "http://[::1]:49193/",
      "http://[::ffff:127.0.0.1]:49193/",
    ]) {
      assert.doesNotThrow(() => assertHttpsUrl(url, "test", {}));
    }

    for (const url of [
      "http://192.168.127.110:49193/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://host.docker.internal/",
      "http://169.254.169.254/",
      "http://100.100.100.200/",
      "http://[fd00:ec2::254]/",
      "http://example.com/",
      "http://8.8.8.8/",
      "file:///etc/passwd",
    ]) {
      assert.throws(() => assertHttpsUrl(url, "test", {}));
    }
  });

  it("permits RFC 1918 and host.docker.internal HTTP only when allowPrivateHttp is true", () => {
    for (const url of [
      "http://192.168.127.110:49193/",
      "http://10.0.0.5:6871/",
      "http://172.16.0.1:8080/",
      "http://172.31.255.254:8080/",
      "http://[::ffff:192.168.127.110]:49193/",
      "http://host.docker.internal:49193/",
      "http://127.0.0.1:49193/",
      "http://localhost:49193/",
      "https://results-receiver.actions.githubusercontent.com/",
    ]) {
      assert.doesNotThrow(() => assertHttpsUrl(url, "test", {}, true));
    }

    for (const url of [
      "http://172.15.255.254/",
      "http://172.32.0.1/",
      "http://169.254.169.254/",
      "http://[::ffff:169.254.169.254]/",
      "http://100.100.100.200/",
      "http://[fd00:ec2::254]/",
      "http://0.0.0.0:49193/",
      "http://192.168.127.110.evil.com/",
      "http://example.com/",
      "http://8.8.8.8/",
    ]) {
      assert.throws(() => assertHttpsUrl(url, "test", {}, true));
    }
  });

  it("permits arbitrary HTTP URLs when WARMSTASH_ALLOW_INSECURE_HTTP=1", () => {
    assert.doesNotThrow(() =>
      assertHttpsUrl("http://example.com/", "test", {
        WARMSTASH_ALLOW_INSECURE_HTTP: "1",
      }),
    );
  });
});
