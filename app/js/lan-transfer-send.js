// LAN profile handoff (Profile -> Second device): the confirm RPC and the
// backup send between them are cancellable only at the bridge. Never send a
// profile after the sheet closed, the user cancelled, or the account changed.

export async function runLanConfirmSend({ invoke, sendBackup, isActive }) {
  const qr = await invoke("transfer_lan_confirm");
  if (!isActive()) {
    invoke("transfer_lan_cancel").catch(() => {});
    return false;
  }
  await sendBackup(qr);
  return isActive();
}

const defaultTr = (key, params) =>
  String(key).replace(/\{(\w+)\}/g, (_, k) => (params && k in params ? String(params[k]) : `{${k}}`));

// Pure phase model for the LAN send status banner. The code card stays mounted
// and visible through confirm -> waiting-peer -> sending -> done so the user
// never loses the 6-digit code after pressing Confirm.
export function lanBannerModel(phase, info = {}, t = defaultTr) {
  switch (phase) {
    case "connecting":
      return {
        phase, tone: "info",
        text: t("Connecting to {name}… Keep both screens open on this Wi-Fi.", { name: info.name || "" }),
        keepCode: false, showConfirm: false, confirmEnabled: false, showCancel: true, showDone: false,
      };
    case "confirm":
      return {
        phase, tone: "info",
        text: t("Compare this code on both devices. Tap Confirm & send here, then confirm on the other device (type y + Enter in a terminal)."),
        keepCode: true, showConfirm: true, confirmEnabled: true, showCancel: true, showDone: false,
      };
    case "waiting-peer":
      return {
        phase, tone: "info",
        text: t("Confirmed here — waiting for {name} to confirm. Keep both screens open and compare the code below.", { name: info.name || "" }),
        keepCode: true, showConfirm: true, confirmEnabled: false, showCancel: true, showDone: false,
      };
    case "sending":
      return {
        phase, tone: "info",
        text: t("Transferring profile — please wait. Keep both screens open and unlocked until you see Done."),
        keepCode: true, showConfirm: false, confirmEnabled: false, showCancel: false, showDone: false,
      };
    case "done":
      return {
        phase, tone: "ok",
        text: t("Profile copied — transfer complete. You can close this window now."),
        keepCode: true, showConfirm: false, confirmEnabled: false, showCancel: false, showDone: true, doneAction: "close",
      };
    case "error":
      return {
        phase, tone: "err",
        text: info.message ? t("Transfer failed: {message}", { message: info.message }) : t("Transfer failed"),
        keepCode: true, showConfirm: false, confirmEnabled: false, showCancel: false, showDone: true, doneAction: "reset",
      };
    default:
      return {
        phase: "idle", tone: "info", text: "",
        keepCode: false, showConfirm: false, confirmEnabled: false, showCancel: false, showDone: false,
      };
  }
}

// Hint line inside the always-visible nearby section. Named t so i18n keys are wired.
export function lanNearbySummary(deviceCount, t = defaultTr) {
  return deviceCount > 0
    ? t("Nearby receivers are listed below — tap one to send this profile.")
    : t("Looking for nearby receivers… Start velta receive on the other device and keep both on this Wi-Fi.");
}
