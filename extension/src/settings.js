import OpenAI from "openai";
export const DEFAULTS = { host: "127.0.0.1", port: 8080, model: "local-model", apiKey: "",
  goal: "Sayfadaki sonucu kontrol et ve sonraki adımı öner", selector: "" };
export const load = () => chrome.storage.local.get(DEFAULTS);
export const client = (s) => new OpenAI({ baseURL: `http://${s.host}:${s.port}/v1`,
  apiKey: s.apiKey || "no-key", timeout: 28000, maxRetries: 0, dangerouslyAllowBrowser: true });
