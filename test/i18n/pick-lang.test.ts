import { expect, it } from "vitest";
import { pickLang, type BilingualText, type StewardLanguage } from "../../src/i18n/index.js";

const SAMPLE: BilingualText = { en: "Manager", zh: "主管" };

it("pickLang：未配置语言默认英文", () => {
	expect(pickLang(undefined, SAMPLE)).toBe("Manager");
});

it("pickLang：en 取英文，zh 取中文", () => {
	expect(pickLang("en", SAMPLE)).toBe("Manager");
	expect(pickLang("zh", SAMPLE)).toBe("主管");
});

it("pickLang：语言联合类型只含 en/zh", () => {
	const langs: StewardLanguage[] = ["en", "zh"];
	expect(langs.map((lang) => pickLang(lang, SAMPLE))).toEqual(["Manager", "主管"]);
});
