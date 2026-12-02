// The one way from Orca-plugin serving to the background service. Seatlink never makes this switch
// itself: a running plugin rereads the config only when Orca activates it again, so the user stops
// it first, then edits the config, then installs the service.
export const SWITCH_STEPS = (file) => `(1) in Orca → Settings → Plugins, disable the seatlink plugin; (2) add "serve": "headless" and "serve_lock": true at the top level of ${file}; (3) run \`seatlink service install\`. Keep Orca running: seatlink wakes bots inside Orca.`;
export const SWITCH_REFUSAL = (file) => ({
  code: "plugin_mode",
  what: `Your config (${file}) says the Orca plugin serves this computer, so seatlink changed nothing and started no background service beside it: two would wake each bot twice.`,
  todo: `To switch to the background service: ${SWITCH_STEPS(file)}`,
  who: "you",
});
