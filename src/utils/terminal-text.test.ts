import { describe, expect, it } from "vitest"
import { sanitizeTerminalDisplayText } from "./terminal-text.js"

// Named attack payloads for readability
const SGR = "\x1b[48;2;1;2;3m" // CSI SGR (background color)
const OSC0 = "\x1b]0;kt-title\x07" // OSC 0 with BEL terminator
const OSC52 = "\x1b]52;c;a2wtLWNsaXA=\x1b\\" // OSC 52 with ESC \ (ST) terminator

describe("sanitizeTerminalDisplayText", () => {
	describe("preservation: safe content passes through unchanged", () => {
		it("empty string", () => {
			expect(sanitizeTerminalDisplayText("")).toBe("")
		})

		it("plain ASCII", () => {
			expect(sanitizeTerminalDisplayText("hello world")).toBe("hello world")
		})

		it("ordinary spaces", () => {
			expect(sanitizeTerminalDisplayText("   ")).toBe("   ")
		})

		it("Unicode text", () => {
			expect(sanitizeTerminalDisplayText("Héllo wörld")).toBe("Héllo wörld")
		})

		it("emoji", () => {
			expect(sanitizeTerminalDisplayText("hello 🎉 world")).toBe("hello 🎉 world")
		})

		it("literal bracket sequence without ESC or C1 introducer", () => {
			expect(sanitizeTerminalDisplayText("[31m")).toBe("[31m")
		})

		it("literal ESC-free OSC-like text", () => {
			expect(sanitizeTerminalDisplayText("]0;title")).toBe("]0;title")
		})
	})

	describe("CSI sequences removed", () => {
		it("7-bit CSI SGR before and after", () => {
			expect(sanitizeTerminalDisplayText(`before${SGR}after`)).toBe("beforeafter")
		})

		it("CSI cursor move", () => {
			expect(sanitizeTerminalDisplayText("\x1b[1;2Htext")).toBe("text")
		})

		it("CSI erase", () => {
			expect(sanitizeTerminalDisplayText("\x1b[2Jtext")).toBe("text")
		})

		it("C1 CSI (0x9B) introduction", () => {
			// C1 CSI = 0x9B, then parameter bytes, then final byte
			expect(sanitizeTerminalDisplayText("\x9b31mtext")).toBe("text")
		})

		it("unterminated CSI drops entire remaining payload", () => {
			// ESC [ followed by parameter bytes but no final byte
			expect(sanitizeTerminalDisplayText("before\x1b[1;2")).toBe("before")
		})
	})

	describe("OSC sequences removed", () => {
		it("OSC 0 with BEL terminator", () => {
			expect(sanitizeTerminalDisplayText(`before${OSC0}after`)).toBe("beforeafter")
		})

		it("OSC 52 with ESC-backslash (ST) terminator", () => {
			expect(sanitizeTerminalDisplayText(`before${OSC52}after`)).toBe("beforeafter")
		})

		it("OSC with C1 ST (0x9C) terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x1b]0;title\x9cafter")).toBe("beforeafter")
		})

		it("C1 OSC (0x9D) with BEL terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x9d0;title\x07after")).toBe("beforeafter")
		})

		it("C1 OSC (0x9D) with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x9d0;title\x1b\\after")).toBe("beforeafter")
		})

		it("unterminated OSC drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x1b]52;c;data")).toBe("before")
		})

		it("unterminated OSC via C1 drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x9d0;title")).toBe("before")
		})
	})

	describe("DCS sequences removed", () => {
		it("7-bit DCS with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x1bPpayload\x1b\\after")).toBe("beforeafter")
		})

		it("7-bit DCS with C1 ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x1bPpayload\x9cafter")).toBe("beforeafter")
		})

		it("C1 DCS (0x90) with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x90payload\x1b\\after")).toBe("beforeafter")
		})

		it("unterminated DCS drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x1bPpayload")).toBe("before")
		})

		it("unterminated C1 DCS drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x90payload")).toBe("before")
		})

		it("BEL inside DCS payload does not terminate — decoy after BEL consumed", () => {
			// DCS is ST-only; BEL must not terminate and must not leak payload text
			expect(sanitizeTerminalDisplayText("before\x1bPpayload\x07decoy\x1b\\after")).toBe("beforeafter")
		})

		it("BEL inside C1 DCS payload does not terminate — decoy after BEL consumed", () => {
			expect(sanitizeTerminalDisplayText("before\x90payload\x07decoy\x1b\\after")).toBe("beforeafter")
		})
	})

	describe("SOS sequences removed", () => {
		it("7-bit SOS with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x1bXpayload\x1b\\after")).toBe("beforeafter")
		})

		it("C1 SOS (0x98) with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x98payload\x1b\\after")).toBe("beforeafter")
		})

		it("unterminated SOS drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x1bXpayload")).toBe("before")
		})

		it("BEL inside SOS payload does not terminate — decoy after BEL consumed", () => {
			expect(sanitizeTerminalDisplayText("before\x1bXpayload\x07decoy\x1b\\after")).toBe("beforeafter")
		})
	})

	describe("PM sequences removed", () => {
		it("7-bit PM with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x1b^payload\x1b\\after")).toBe("beforeafter")
		})

		it("C1 PM (0x9E) with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x9epayload\x1b\\after")).toBe("beforeafter")
		})

		it("unterminated PM drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x1b^payload")).toBe("before")
		})

		it("BEL inside PM payload does not terminate — decoy after BEL consumed", () => {
			expect(sanitizeTerminalDisplayText("before\x1b^payload\x07decoy\x1b\\after")).toBe("beforeafter")
		})
	})

	describe("APC sequences removed", () => {
		it("7-bit APC with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x1b_payload\x1b\\after")).toBe("beforeafter")
		})

		it("C1 APC (0x9F) with ST terminator", () => {
			expect(sanitizeTerminalDisplayText("before\x9fpayload\x1b\\after")).toBe("beforeafter")
		})

		it("unterminated APC drops entire remaining payload", () => {
			expect(sanitizeTerminalDisplayText("before\x1b_payload")).toBe("before")
		})

		it("BEL inside APC payload does not terminate — decoy after BEL consumed", () => {
			expect(sanitizeTerminalDisplayText("before\x1b_payload\x07decoy\x1b\\after")).toBe("beforeafter")
		})
	})

	describe("other ESC sequences removed", () => {
		it("ESC followed by single non-introducer character", () => {
			// ESC = selects application keypad mode
			expect(sanitizeTerminalDisplayText("before\x1b=after")).toBe("beforeafter")
		})

		it("ESC followed by letter (not a recognized introducer)", () => {
			expect(sanitizeTerminalDisplayText("before\x1bcafter")).toBe("beforeafter")
		})

		it("lone ESC at end of input", () => {
			expect(sanitizeTerminalDisplayText("before\x1b")).toBe("before")
		})
	})

	describe("adjacent and compound attacks", () => {
		it("two attacks adjacent", () => {
			expect(sanitizeTerminalDisplayText(`${SGR}${OSC0}text`)).toBe("text")
		})

		it("attacks surrounding text", () => {
			expect(sanitizeTerminalDisplayText(`${SGR}middle${OSC52}`)).toBe("middle")
		})

		it("text following a valid terminator is preserved", () => {
			// OSC terminated by ESC \ must preserve exactly what comes after
			expect(sanitizeTerminalDisplayText(`\x1b]0;title\x1b\\decoy`)).toBe("decoy")
		})

		it("the first BEL ends an OSC, and later text is kept", () => {
			expect(sanitizeTerminalDisplayText("\x1b]0;pay\x07load\x07after")).toBe("loadafter")
		})
	})

	describe("CR/LF/tab normalization", () => {
		it("CR becomes space", () => {
			expect(sanitizeTerminalDisplayText("a\rb")).toBe("a b")
		})

		it("LF becomes space", () => {
			expect(sanitizeTerminalDisplayText("a\nb")).toBe("a b")
		})

		it("tab becomes space", () => {
			expect(sanitizeTerminalDisplayText("a\tb")).toBe("a b")
		})

		it("multiple whitespace controls become spaces", () => {
			expect(sanitizeTerminalDisplayText("a\r\n\tb")).toBe("a   b")
		})
	})

	describe("other C0, DEL, and C1 controls removed", () => {
		it("NUL (0x00) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x00b")).toBe("ab")
		})

		it("BEL (0x07) removed when standalone", () => {
			expect(sanitizeTerminalDisplayText("a\x07b")).toBe("ab")
		})

		it("BS (0x08) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x08b")).toBe("ab")
		})

		it("VT (0x0B) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x0bb")).toBe("ab")
		})

		it("FF (0x0C) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x0cb")).toBe("ab")
		})

		it("SO (0x0E) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x0eb")).toBe("ab")
		})

		it("SI (0x0F) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x0fb")).toBe("ab")
		})

		it("DEL (0x7F) removed", () => {
			expect(sanitizeTerminalDisplayText("a\x7fb")).toBe("ab")
		})

		it("C1 range 0x80–0x8F removed (non-sequence C1)", () => {
			// These are C1 controls that don't introduce a recognized sequence
			expect(sanitizeTerminalDisplayText("a\x80b")).toBe("ab")
			expect(sanitizeTerminalDisplayText("a\x8fb")).toBe("ab")
		})

		it("C1 ST (0x9C) removed when standalone (not part of a sequence)", () => {
			expect(sanitizeTerminalDisplayText("a\x9cb")).toBe("ab")
		})
	})
})
