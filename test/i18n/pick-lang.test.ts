import { expect, it } from "vitest";
import { pickLang, type BilingualText, type StewardLanguage } from "../../src/i18n/index.js";

const SAMPLE: BilingualText = { en: "Manager", zh: "主管" };

it("pickLang: unconfigured language defaults to English", () => {
	expect(pickLang(undefined, SAMPLE)).toBe("Manager");
});

it("pickLang: en yields English, zh yields Chinese", () => {
	expect(pickLang("en", SAMPLE)).toBe("Manager");
	expect(pickLang("zh", SAMPLE)).toBe("主管");
});

it("pickLang: language union only contains en/zh", () => {
	const langs: StewardLanguage[] = ["en", "zh"];
	expect(langs.map((lang) => pickLang(lang, SAMPLE))).toEqual(["Manager", "主管"]);
});
