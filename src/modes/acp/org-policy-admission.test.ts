import { expect, it, vi } from "vitest"
import { AcpOrgPolicyAdmission } from "./org-policy-admission.js"

it("does not start a credential commit during session setup or open a session during a commit", async () => {
	const admission = new AcpOrgPolicyAdmission()
	let finishOpening!: () => void
	const opening = admission.open(
		() =>
			new Promise<void>((resolve) => {
				finishOpening = resolve
			}),
	)
	const change = vi.fn(async () => "committed")
	await expect(admission.commit(() => false, change)).rejects.toThrow(/Wait for current work/)
	expect(change).not.toHaveBeenCalled()
	await vi.waitFor(() => expect(finishOpening).toBeDefined())
	finishOpening()
	await opening

	let finishCommit!: () => void
	const changing = admission.commit(
		() => false,
		() =>
			new Promise<void>((resolve) => {
				finishCommit = resolve
			}),
	)
	await expect(admission.open(change)).rejects.toThrow(/sign-in is being applied/)
	await expect(admission.refresh()).rejects.toThrow(/sign-in is being applied/)
	finishCommit()
	await changing
	await expect(admission.open(change)).resolves.toBe("committed")
})
