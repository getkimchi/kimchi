export interface AddressRow {
	host: string
	publicOnly: "allow" | "block"
	optIn: "allow" | "block"
	reason?: string
}

export const ADDRESS_TABLE: readonly AddressRow[] = [
	{ host: "0.0.0.0", publicOnly: "block", optIn: "block", reason: "unspecified address" },
	{ host: "0", publicOnly: "block", optIn: "block", reason: "unspecified address" },
	{ host: "[::]", publicOnly: "block", optIn: "block", reason: "unspecified address" },
	{ host: "[::1]", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "[::ffff:7f00:1]", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "2130706433", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "0x7f.1", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "127.1", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "[fe80::1]", publicOnly: "block", optIn: "block", reason: "link-local / cloud metadata" },
	{
		host: "[::ffff:169.254.169.254]",
		publicOnly: "block",
		optIn: "block",
		reason: "link-local / cloud metadata",
	},
	{
		host: "169.254.169.254",
		publicOnly: "block",
		optIn: "block",
		reason: "link-local / cloud metadata",
	},
	{
		host: "[64:ff9b::a9fe:a9fe]",
		publicOnly: "block",
		optIn: "block",
		reason: "link-local / cloud metadata",
	},
	{
		host: "[64:ff9b:1:a9fe:a9:fe00:808:808]",
		publicOnly: "block",
		optIn: "block",
		reason: "link-local / cloud metadata",
	},
	{
		host: "[64:ff9b:1:a00:0:500:808:808]",
		publicOnly: "block",
		optIn: "allow",
		reason: "private network",
	},
	{
		host: "[64:ff9b:1:c612:0:100:808:808]",
		publicOnly: "block",
		optIn: "block",
		reason: "reserved address",
	},
	{ host: "[64:ff9b:1:5db8:d7:e00:808:808]", publicOnly: "allow", optIn: "allow" },
	{ host: "[64:ff9b::5db8:d70e]", publicOnly: "allow", optIn: "allow" },
	{ host: "[2002:5db8:d70e::]", publicOnly: "allow", optIn: "allow" },
	{ host: "[64:ff9b::a00:5]", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "[2002:c0a8:101::]", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "[64:ff9b::7f00:1]", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "[64:ff9b:1:7f00:0:100::]", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "[2002:7f00:1::]", publicOnly: "block", optIn: "allow", reason: "loopback" },
	{ host: "[64:ff9b::6440:1]", publicOnly: "block", optIn: "allow", reason: "carrier-grade NAT" },
	{
		host: "[2002:a9fe:a9fe::]",
		publicOnly: "block",
		optIn: "block",
		reason: "link-local / cloud metadata",
	},
	{ host: "[64:ff9b::]", publicOnly: "block", optIn: "block", reason: "unspecified address" },
	{ host: "[2002:ffff:ffff::]", publicOnly: "block", optIn: "block", reason: "broadcast" },
	{ host: "[64:ff9b::e000:1]", publicOnly: "block", optIn: "block", reason: "multicast" },
	{ host: "[2002:c612:1::]", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "[2001:0:4136:e378::1]", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "[100::1]", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "[::8.8.8.8]", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "[::ffff:8.8.8.8]", publicOnly: "allow", optIn: "allow" },
	{ host: "[::ffff:10.0.0.5]", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "10.0.0.5", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "172.16.0.1", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "172.31.255.255", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "192.168.1.1", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "[fc00::1]", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "[fd12::1]", publicOnly: "block", optIn: "allow", reason: "private network" },
	{ host: "100.64.0.1", publicOnly: "block", optIn: "allow", reason: "carrier-grade NAT" },
	{ host: "198.18.0.1", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "192.0.0.1", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "[fec0::1]", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "[2001::1]", publicOnly: "block", optIn: "block", reason: "reserved address" },
	{ host: "224.0.0.1", publicOnly: "block", optIn: "block", reason: "multicast" },
	{ host: "255.255.255.255", publicOnly: "block", optIn: "block", reason: "broadcast" },
	{ host: "localhost", publicOnly: "block", optIn: "allow", reason: "local hostname" },
	{ host: "foo.localhost", publicOnly: "block", optIn: "allow", reason: "local hostname" },
	{ host: "printer.local", publicOnly: "block", optIn: "allow", reason: "local hostname" },
	{
		host: "metadata.google.internal",
		publicOnly: "block",
		optIn: "block",
		reason: "cloud metadata",
	},
	{ host: "93.184.215.14", publicOnly: "allow", optIn: "allow" },
	{ host: "[2606:4700::1111]", publicOnly: "allow", optIn: "allow" },
	{ host: "172.15.0.1", publicOnly: "allow", optIn: "allow" },
	{ host: "172.32.0.1", publicOnly: "allow", optIn: "allow" },
]

export function urlHostOf(row: AddressRow): string {
	return new URL(`http://${row.host}/`).hostname.replace(/^\[(.*)\]$/, "$1")
}
