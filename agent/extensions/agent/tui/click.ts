import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi positions the caret and handles selection. Herdr can report a drag without
// changing cells; passing that jitter through cancels clicks (including links).
export default function click(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget("garime-click", (tui) => {
			const viewport = tui as unknown as { handleViewportInput?: (data: string) => unknown };
			const handle = viewport.handleViewportInput;
			const widget = { render: () => [], invalidate() {} };
			if (!handle) return widget;

			let press: string | undefined;
			const filtered = (data: string) => {
				const event = /^\x1b\[<(\d+);(\d+;\d+)([Mm])$/.exec(data);
				if (event) {
					const button = Number(event[1]);
					const left = (button & 3) === 0 && (button & 64) === 0;
					if (left && event[3] === "M") {
						const motion = (button & 32) !== 0;
						if (motion && press === event[2]) return { consume: true };
						press = motion ? undefined : event[2];
					} else press = undefined;
				}
				return handle.call(tui, data);
			};
			viewport.handleViewportInput = filtered;
			return {
				...widget,
				dispose() {
					if (viewport.handleViewportInput === filtered) viewport.handleViewportInput = handle;
				},
			};
		});
	});
}
