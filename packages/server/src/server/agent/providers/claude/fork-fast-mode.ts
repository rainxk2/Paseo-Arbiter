// Fork: Claude Fast needs paid usage credits, so on a subscription the toggle turns on and does
// nothing. With this off, every Claude model counts as non-Fast: the toggle is hidden, a stored
// `fast_mode: true` is dropped, and a launch that asks for Fast is refused. Set it to true to bring
// Fast back. Codex Fast (`service_tier`) is separate and stays on.
export const CLAUDE_FAST_MODE_ENABLED = false;
