import assert from "node:assert/strict";
import { test } from "node:test";

import { isLocalNetworkAddress, isPublicAddress } from "../src/utils/address.js";
import { BlockedAddressError, downloadPage } from "../src/utils/download.js";
import { withTestServer } from "./helpers/http-server.js";

test("isPublicAddress accepts only addresses of the public internet", () => {
  for (const address of [
    "1.1.1.1",
    "172.15.0.1",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700::1111",
    "64:ff9b::101:101",
  ]) {
    assert.equal(isPublicAddress(address), true, address);
  }

  for (const address of [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:1.1.1.1",
    "64:ff9b::7f00:1", // NAT64 for 127.0.0.1
    "64:ff9b::a9fe:a9fe", // NAT64 for 169.254.169.254
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "2002:7f00:1::",
    "2001:db8::1",
    "localhost",
    "",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("isLocalNetworkAddress recognises this machine and its IPv6 network", () => {
  const details = { netmask: "", mac: "", internal: false };
  const interfaces = {
    eth0: [
      { ...details, family: "IPv4" as const, address: "5.6.7.8", cidr: "5.6.7.8/20" },
      {
        ...details,
        family: "IPv6" as const,
        address: "2a02:1:2:3::4",
        cidr: "2a02:1:2:3::4/64",
        scopeid: 0,
      },
    ],
  };

  for (const address of ["5.6.7.8", "2a02:1:2:3::4", "2a02:1:2:3::1"]) {
    assert.equal(isLocalNetworkAddress(address, interfaces), true, address);
  }
  // Other servers in the same public IPv4 range are ordinary websites.
  for (const address of ["5.6.7.9", "2a02:1:2:4::1", "1.1.1.1"]) {
    assert.equal(isLocalNetworkAddress(address, interfaces), false, address);
  }
});

test("downloadPage understands redirects with unescaped UTF-8 characters", async () => {
  await withTestServer(
    (request, response) => {
      if (request.url === "/") {
        response.statusCode = 302;
        response.setHeader("location", Buffer.from("/größe").toString("latin1"));
        response.end();
        return;
      }
      response.end("found");
    },
    async (baseUrl) => {
      const page = await downloadPage(baseUrl, { timeoutMs: 2_000, isAllowedAddress: () => true });
      assert.equal(page.url, `${baseUrl}/gr%C3%B6%C3%9Fe`);
    },
  );
});

test("downloadPage checks the address of every redirect", async () => {
  let requests = 0;

  await withTestServer(
    (request, response) => {
      requests += 1;
      response.statusCode = 302;
      response.setHeader("location", decodeURIComponent((request.url ?? "").slice(1)));
      response.end();
    },
    async (baseUrl) => {
      const { port } = new URL(baseUrl);
      // Only the first server is allowed. "localhost" has to be resolved first.
      const isAllowedAddress = (address: string) => address === "127.0.0.1" && requests === 0;

      for (const target of [`http://127.0.0.2:${port}/`, `http://localhost:${port}/`]) {
        requests = 0;
        await assert.rejects(
          downloadPage(`${baseUrl}/${encodeURIComponent(target)}`, {
            timeoutMs: 2_000,
            isAllowedAddress,
          }),
          BlockedAddressError,
        );
        assert.equal(requests, 1);
      }
    },
  );
});

test("downloadPage gives up on redirect loops", async () => {
  let requests = 0;

  await withTestServer(
    (_request, response) => {
      requests += 1;
      response.statusCode = 301;
      response.setHeader("location", "/again");
      response.end();
    },
    async (baseUrl) => {
      await assert.rejects(
        downloadPage(baseUrl, { timeoutMs: 2_000, isAllowedAddress: () => true }),
        /More than 20 redirects/,
      );
    },
  );

  assert.equal(requests, 21);
});
