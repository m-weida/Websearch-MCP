import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

/** Networks with only IPv6 reach an IPv4 address through this prefix plus that address. */
const NAT64_PREFIX = "64:ff9b::";

const blockedIPv4 = new BlockList();
const blockedIPv6 = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT, also used by Tailscale
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, including cloud metadata services
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // former 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
] as const) {
  blockedIPv4.addSubnet(network, prefix, "ipv4");
  blockedIPv6.addSubnet(NAT64_PREFIX + network, 96 + prefix, "ipv6");
}

// Public IPv6 addresses all come from this block. Loopback, link-local, unique
// local and IPv4-mapped addresses are outside of it.
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
globalIPv6.addSubnet(NAT64_PREFIX, 96, "ipv6");

for (const [network, prefix] of [
  ["2001::", 23], // protocol assignments, including Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which embeds an IPv4 address
  ["3fff::", 20], // documentation
] as const) {
  blockedIPv6.addSubnet(network, prefix, "ipv6");
}

/** Whether an IP address belongs to the public internet. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blockedIPv4.check(address, "ipv4");
    case 6:
      return globalIPv6.check(address, "ipv6") && !blockedIPv6.check(address, "ipv6");
    default:
      return false;
  }
}

/**
 * Whether an address belongs to this machine or its IPv6 network. Both can be
 * public addresses, but connecting to them from here bypasses the router's
 * firewall. Neighbours in a public IPv4 range are usually unrelated servers.
 */
export function isLocalNetworkAddress(address: string, interfaces = networkInterfaces()): boolean {
  const local = new BlockList();
  for (const entry of Object.values(interfaces).flat()) {
    if (entry?.family === "IPv4") {
      local.addAddress(entry.address, "ipv4");
    } else if (entry?.family === "IPv6") {
      const prefix = Number(entry.cidr?.split("/")[1] ?? 128);
      local.addSubnet(entry.address, prefix, "ipv6");
    }
  }

  return isIP(address) !== 0 && local.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}
