import { afterEach, expect, it, vi } from "vitest"
import { createExtensionApi } from "../extensions/__mocks__/extension-api.js"
import { resetOrgPolicyForTests } from "../org-policy.js"
import { setOrgPolicyForTests } from "../org-policy.test-utils.js"
import { policyManagedExtensionFactories } from "./filter.js"

afterEach(resetOrgPolicyForTests)

it("re-evaluates a managed factory on each binding without replacing the factory list", async () => {
	const factory = vi.fn()
	const [managed] = policyManagedExtensionFactories([{ id: "tools.web_search", factory }])
	const { api: pi } = createExtensionApi()
	await setOrgPolicyForTests({ resources: { "tools.web_search": "FORCE_OFF" } })
	await managed(pi)
	expect(factory).not.toHaveBeenCalled()
	await setOrgPolicyForTests({ resources: { "tools.web_search": "FORCE_ON" } })
	await managed(pi)
	expect(factory).toHaveBeenCalledExactlyOnceWith(pi)
	await setOrgPolicyForTests({ resources: { "tools.web_search": "FORCE_OFF" } })
	await managed(pi)
	expect(factory).toHaveBeenCalledOnce()
})
