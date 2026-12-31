import type { Theme } from "@earendil-works/pi-coding-agent"

export type Rgb = { r: number; g: number; b: number }

// 6x6x6 color cube channel values used by pi's 256color fallback.
const CUBE_VALUES = [0, 95, 135, 175, 215, 255]

function xterm256ToRgb(index: number): Rgb | null {
	if (!Number.isInteger(index) || index < 0 || index > 255) return null
	if (index < 16) {
		// Standard 16 ANSI colors — terminal-defined, approximate with VS Code defaults.
		const basic: Array<[number, number, number]> = [
			[0, 0, 0],
			[128, 0, 0],
			[0, 128, 0],
			[128, 128, 0],
			[0, 0, 128],
			[128, 0, 128],
			[0, 128, 128],
			[192, 192, 192],
			[128, 128, 128],
			[255, 0, 0],
			[0, 255, 0],
			[255, 255, 0],
			[0, 0, 255],
			[255, 0, 255],
			[0, 255, 255],
			[255, 255, 255],
		]
		const [r, g, b] = basic[index]
		return { r, g, b }
	}
	if (index < 232) {
		const i = index - 16
		return {
			r: CUBE_VALUES[Math.floor(i / 36) % 6],
			g: CUBE_VALUES[Math.floor(i / 6) % 6],
			b: CUBE_VALUES[i % 6],
		}
	}
	const level = 8 + (index - 232) * 10
	return { r: level, g: level, b: level }
}

function parseAnsiRgb(ansi: string): Rgb | null {
	if (!ansi) return null
	const esc = "\u001b"
	// Truecolor: \e[38;2;R;G;Bm or \e[48;2;R;G;Bm
	const tc = ansi.match(new RegExp(`${esc}\\[(?:38|48);2;(\\d+);(\\d+);(\\d+)m`))
	if (tc) return { r: +tc[1], g: +tc[2], b: +tc[3] }
	// 256-color: \e[38;5;Nm or \e[48;5;Nm — happens on Apple Terminal, screen, etc.
	const idx = ansi.match(new RegExp(`${esc}\\[(?:38|48);5;(\\d+)m`))
	if (idx) return xterm256ToRgb(+idx[1])
	return null
}

export function safeFgAnsi(theme: Theme, key: string): string | null {
	try {
		const ansi = theme?.getFgAnsi?.(key as Parameters<Theme["getFgAnsi"]>[0])
		return typeof ansi === "string" && ansi.length > 0 ? ansi : null
	} catch {
		return null
	}
}

function safeBgAnsi(theme: Theme, key: string): string | null {
	try {
		const ansi = theme?.getBgAnsi?.(key as Parameters<Theme["getBgAnsi"]>[0])
		return typeof ansi === "string" && ansi.length > 0 ? ansi : null
	} catch {
		return null
	}
}

export function themeFgRgb(theme: Theme, key: string): Rgb | null {
	const ansi = safeFgAnsi(theme, key)
	return ansi ? parseAnsiRgb(ansi) : null
}

export function themeBgRgb(theme: Theme, key: string): Rgb | null {
	const ansi = safeBgAnsi(theme, key)
	return ansi ? parseAnsiRgb(ansi) : null
}
