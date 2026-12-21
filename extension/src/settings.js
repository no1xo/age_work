import { validateSettings } from "./validation.js";

export const DEFAULTS = {
  host: "127.0.0.1",
  port: 8765,
  goal: "Sayfadaki sonucu kontrol et ve sonraki adımı öner",
  selector: ""
};

export const load = async () => validateSettings(await chrome.storage.local.get(DEFAULTS));
