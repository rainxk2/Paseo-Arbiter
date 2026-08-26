// Shared wire marker for failures emitted by the in-runtime fast-launch entry.
//
// Keep this in a dependency-free module so the ordinary launcher and the Electron/Node entry
// cannot silently drift to different protocol markers.
export const FAST_LAUNCH_ERROR = "FAST_LAUNCH_ERROR";
