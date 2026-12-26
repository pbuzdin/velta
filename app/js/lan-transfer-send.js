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
