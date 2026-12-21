import type { Component } from "@earendil-works/pi-tui"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { RST_FG, TRUECOLOR } from "../../ansi.js"
import { plainChristmasPepperRows } from "../../components/logo-art.js"

/**
 * The kimchi snow globe (`/shake`).
 *
 * Renders the Santa-hatted pepper inside a globe; shaking swirls the snow
 * chaotically, then it settles onto the globe floor. Every particle position
 * is a pure function of the frame index, so any frame is reproducible in
 * tests. The component owns its animation timer and stops it on dispose; the
 * extension removes the widget when the animation completes.
 */

export const SNOW_GLOBE_WIDGET_KEY = "kimchi-xmas-globe"
export const SNOW_GLOBE_FRAME_MS = 90
/** Shake phase: chaotic swirl. */
export const SNOW_GLOBE_SHAKE_FRAMES = 14
/** Settle phase: particles fall to the floor and pack. */
export const SNOW_GLOBE_SETTLE_FRAMES = 26
/** Total animation length; the widget auto-removes afterwards. */
export const SNOW_GLOBE_TOTAL_FRAMES = SNOW_GLOBE_SHAKE_FRAMES + SNOW_GLOBE_SETTLE_FRAMES + 8

const GLOBE_ROWS = [
	"    ╭─────────────╮    ",
	"   ╱               ╲   ",
	"  │                 │  ",
	"  │                 │  ",
	"  │                 │  ",
	"  │                 │  ",
	"  │                 │  ",
	"  │                 │  ",
	"  │                 │  ",
	"   ╲               ╱   ",
	"    ╰───────┴─────╯    ",
	"      ▄▄▄▄▂▂▂▄▄▄▄      ",
]
/** Columns of the globe interior that can hold snow (the blank glass area
 *  between the `│` borders — cols 3 through 19 inclusive). */
const INTERIOR_X0 = 3
const INTERIOR_X1 = 19
/** Inclusive interior span: cols INTERIOR_X0..INTERIOR_X1 both reachable. */
const INTERIOR_WIDTH = INTERIOR_X1 - INTERIOR_X0 + 1
const SNOW_ROW0 = 2
const SNOW_ROW1 = 8
const PARTICLE_COUNT = 16

const SNOW_GLOBE_BRIGHT_FG = TRUECOLOR ? "\x1b[38;2;235;240;244m" : "\x1b[38;5;253m"
const SNOW_GLOBE_DIM_FG = TRUECOLOR ? "\x1b[38;2;168;178;190m" : "\x1b[38;5;145m"

/** Deterministic hash → [0, 1). */
function globeRandom(seed: number): number {
	const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453
	return x - Math.floor(x)
}

interface GlobeParticle {
	x: number
	y: number
	glyph: string
	bright: boolean
}

/** One particle's position at a frame, in globe-local coordinates. */
function particleAt(index: number, frame: number): GlobeParticle {
	const bright = globeRandom(index * 37 + 23) < 0.6
	const glyph = globeRandom(index * 31 + 17) < 0.7 ? "❄" : "❅"
	const interiorWidth = INTERIOR_WIDTH
	if (frame < SNOW_GLOBE_SHAKE_FRAMES) {
		// Chaotic swirl: position derived from frame + index entropy only.
		return {
			x: INTERIOR_X0 + Math.floor(globeRandom(frame * 61 + index * 7 + 1) * interiorWidth),
			y: SNOW_ROW0 + Math.floor(globeRandom(frame * 17 + index * 13 + 5) * (SNOW_ROW1 - SNOW_ROW0 + 1)),
			glyph,
			bright,
		}
	}

	// Settle: the particle falls from where the shake left it toward a packed
	// floor slot; the fall is monotonic so it reads as settling.
	const startFrame = SNOW_GLOBE_SHAKE_FRAMES
	const startX = INTERIOR_X0 + Math.floor(globeRandom(startFrame * 61 + index * 7 + 1) * interiorWidth)
	const startY = SNOW_ROW0 + Math.floor(globeRandom(startFrame * 17 + index * 13 + 5) * (SNOW_ROW1 - SNOW_ROW0 + 1))
	const slotX = INTERIOR_X0 + (index % interiorWidth)
	const t = frame - startFrame
	const y = Math.min(SNOW_ROW1, startY + Math.ceil(t / 2))
	const x = t <= 0 ? startX : Math.round(startX + (slotX - startX) * Math.min(1, t / 12))
	return { x, y, glyph, bright }
}

/** Render the snow globe at an animation frame, fitted into `width` columns. */
export function snowGlobeLines(frame: number): string[] {
	// Character grid: glyphs + per-cell color codes.
	const cells: { ch: string; color?: string }[][] = GLOBE_ROWS.map((row) =>
		[...row].map((ch) => ({ ch, color: ch === " " ? undefined : "\x1b[38;5;245m" })),
	)

	// Stamp the Christmas pepper into the globe, hat and all.
	const pepper = plainChristmasPepperRows()
	const pepperTop = 2
	const pepperLeft = 4
	cells.forEach((row, y) => {
		const art = pepper[y - pepperTop]
		if (!art) return
		;[...art].forEach((ch, i) => {
			const cell = row[pepperLeft + i]
			if (cell && ch !== " ") cell.ch = ch
		})
	})

	// Particles: drawn last so snow falls in front of the pepper, but only
	// into cells that are still blank (never over art or glass).
	for (let i = 0; i < PARTICLE_COUNT; i++) {
		const p = particleAt(i, frame)
		const row = cells[p.y]
		const cell = row?.[p.x]
		if (cell && cell.ch === " ") {
			cell.ch = p.glyph
			cell.color = p.bright ? SNOW_GLOBE_BRIGHT_FG : SNOW_GLOBE_DIM_FG
		}
	}

	const lines = cells.map((row) =>
		row.map((cell) => (cell.color ? `${cell.color}${cell.ch}${RST_FG}` : cell.ch)).join(""),
	)

	// Wobble the globe ±1 column during the shake so the shake reads physically.
	const wobble = frame < SNOW_GLOBE_SHAKE_FRAMES ? (frame % 2 === 0 ? 1 : -1) : 0
	const pad = wobble >= 0 ? " ".repeat(wobble) : ""
	if (wobble < 0) {
		return lines.map((line) => (visibleWidth(line) > 1 ? line.slice(1) : line))
	}
	return lines.map((line) => pad + line)
}

/** The animated snow-globe component. Owns its timer; dispose stops it. */
export class SnowGlobeComponent implements Component {
	private frame = 0
	private timer?: ReturnType<typeof setInterval>

	constructor(private readonly onDone: () => void) {}

	start(requestRender: () => void): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			this.frame++
			if (this.frame >= SNOW_GLOBE_TOTAL_FRAMES) {
				this.stop()
				this.onDone()
				return
			}
			requestRender()
		}, SNOW_GLOBE_FRAME_MS)
		this.timer.unref?.()
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = undefined
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		return snowGlobeLines(this.frame).map((line) => truncateToWidth(line, Math.max(1, width)))
	}

	dispose(): void {
		this.stop()
	}
}
