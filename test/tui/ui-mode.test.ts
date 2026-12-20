import { expect, it, vi } from "vitest";
import { StewardUI } from "../../src/tui/ui.ts";

type UiCtor = ConstructorParameters<typeof StewardUI>;
type FakeCtx = NonNullable<ReturnType<UiCtor[2]>>;

function makePi() {
	const sendUserMessage = vi.fn();
	const pi = { sendUserMessage } as unknown as UiCtor[0];
	return { pi, sendUserMessage };
}

function makeRuntime(): UiCtor[1] {
	return {
		config: { language: "en" },
		focus: undefined,
		tracker: { get: () => undefined },
	} as unknown as UiCtor[1];
}

function makeCtx(mode: string): FakeCtx & {
	ui: FakeCtx["ui"] & {
		notify: ReturnType<typeof vi.fn>;
		getEditorComponent: ReturnType<typeof vi.fn>;
		setEditorComponent: ReturnType<typeof vi.fn>;
		setWidget: ReturnType<typeof vi.fn>;
	};
} {
	const previousEditor = () => undefined;
	const ctx = {
		mode,
		ui: {
			theme: {},
			notify: vi.fn(),
			getEditorComponent: vi.fn(() => previousEditor),
			setEditorComponent: vi.fn(),
			setWidget: vi.fn(),
		},
	};
	return ctx as unknown as ReturnType<typeof makeCtx>;
}

it("does not activate in non-TUI mode and can attach once a TUI context appears", () => {
	const { pi, sendUserMessage } = makePi();
	const onModeChange = vi.fn();
	let ctx: FakeCtx | undefined = makeCtx("print");
	const ui = new StewardUI(pi, makeRuntime(), () => ctx, onModeChange);

	ui.enter("do work");
	expect(ui.inMode).toBe(false);
	expect(onModeChange).not.toHaveBeenCalled();
	expect(sendUserMessage).not.toHaveBeenCalled();
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("requires interactive mode"), "warning");
	expect(ctx.ui.setEditorComponent).not.toHaveBeenCalled();
	expect(ctx.ui.setWidget).not.toHaveBeenCalled();

	ui.attach();
	expect(ui.inMode).toBe(false);
	expect(onModeChange).not.toHaveBeenCalled();

	ctx = makeCtx("tui");
	ui.attach();
	expect(ui.inMode).toBe(true);
	expect(onModeChange).toHaveBeenCalledTimes(1);
	expect(onModeChange).toHaveBeenCalledWith(true);
	expect(ctx.ui.setEditorComponent).toHaveBeenCalledTimes(1);
	expect(ctx.ui.setWidget).toHaveBeenCalledTimes(1);
});

it("does not activate when no context is available, then attaches after a TUI context arrives", () => {
	const { pi, sendUserMessage } = makePi();
	const onModeChange = vi.fn();
	let ctx: FakeCtx | undefined;
	const ui = new StewardUI(pi, makeRuntime(), () => ctx, onModeChange);

	ui.enter("do work");
	expect(ui.inMode).toBe(false);
	expect(onModeChange).not.toHaveBeenCalled();
	expect(sendUserMessage).not.toHaveBeenCalled();

	ctx = makeCtx("tui");
	ui.attach();
	expect(ui.inMode).toBe(true);
	expect(onModeChange).toHaveBeenCalledWith(true);
	expect(ctx.ui.setEditorComponent).toHaveBeenCalledTimes(1);
	expect(ctx.ui.setWidget).toHaveBeenCalledTimes(1);
});

it("activates before sending the task in TUI mode and restores the editor on exit", () => {
	const { pi, sendUserMessage } = makePi();
	const timeline: string[] = [];
	sendUserMessage.mockImplementation(() => timeline.push("send"));
	const onModeChange = vi.fn((inMode: boolean) => timeline.push(`mode:${inMode}`));
	const ctx = makeCtx("tui");
	const previousEditor = ctx.ui.getEditorComponent();
	const ui = new StewardUI(pi, makeRuntime(), () => ctx, onModeChange);

	ui.enter("do work");
	expect(ui.inMode).toBe(true);
	expect(onModeChange).toHaveBeenCalledWith(true);
	expect(timeline).toEqual(["mode:true", "send"]);
	expect(ctx.ui.setEditorComponent).toHaveBeenCalledTimes(1);
	expect(ctx.ui.setWidget).toHaveBeenCalledWith("steward-panel", expect.any(Function), { placement: "aboveEditor" });

	ui.exit();
	expect(ui.inMode).toBe(false);
	expect(onModeChange).toHaveBeenLastCalledWith(false);
	expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("steward-panel", undefined);
	expect(ctx.ui.setEditorComponent).toHaveBeenLastCalledWith(previousEditor);
});

it("keeps active and onModeChange untouched when applying the TUI attachment throws", () => {
	const { pi, sendUserMessage } = makePi();
	const onModeChange = vi.fn();
	const ctx = makeCtx("tui");
	ctx.ui.setWidget.mockImplementation(() => {
		throw new Error("widget failed");
	});
	const ui = new StewardUI(pi, makeRuntime(), () => ctx, onModeChange);

	expect(() => ui.enter("do work")).toThrow("widget failed");
	expect(ui.inMode).toBe(false);
	expect(onModeChange).not.toHaveBeenCalled();
	expect(sendUserMessage).not.toHaveBeenCalled();
});
