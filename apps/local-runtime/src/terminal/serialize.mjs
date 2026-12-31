// The addon's own types pull the browser's DOM types into the daemon: `serialize.d.mts` says what is used of it.
import addon from "@xterm/addon-serialize";

export const createSerializer = () => new addon.SerializeAddon();
