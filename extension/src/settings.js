import { validateSettings } from "./validation.js";

export const DEFAULTS = {
  host: "127.0.0.1",
  port: 8765,
  goal: "Sayfadaki sonucu kontrol et ve sonraki adımı öner",
  selector: "",
  age_new_enabled: false,
  age_new_port: 8766,
  age_new_token: ""
};

export const load = async () => validateSettings(await chrome.storage.local.get(DEFAULTS));
