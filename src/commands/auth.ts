/**
 * `kimchi auth …` — Pi ≥1.6 ships `pi auth login|logout <provider>`, which would
 * be reached through kimchi's fall-through to Pi's CLI and store provider
 * credentials outside kimchi's sign-in flow. Kimchi owns sign-in (`kimchi
 * login`); accepting a separate provider-credential flow requires an explicit
 * product decision, so the subcommand is intercepted until that decision changes.
 */
export async function runAuth(args: string[]): Promise<number> {
	const sub = args[0]
	const hint =
		sub === "logout"
			? "To sign out of Kimchi, run /logout inside a session."
			: "To sign in, run `kimchi login` (SSO, account, or API key)."
	console.error(`kimchi: \`auth${sub ? ` ${sub}` : ""}\` is not available. ${hint}`)
	return 2
}
