import axios from "axios";
import { load } from "cheerio";

import { MacroData, MacroIndicator } from "../../../contracts/market";

const definitions = [
    { id: "keyRate", label: "Ключевая ставка", path: "/hd_base/KeyRate/" },
    { id: "ruonia", label: "Ставка RUONIA", path: "/hd_base/ruonia/dynamics/" },
    { id: "inflation", label: "Инфляция", path: "/hd_base/infl/" },
] as const;
const months = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const clean = (value: string) => value.replace(/\s+/g, " ").trim();
const isoDate = (value: string): string | null => {
    const match = value.match(/^(?:с )?(\d{2})\.(\d{2})\.(\d{4})$/);
    if (!match) {return null;}
    const date = `${match[3]}-${match[2]}-${match[1]}`;
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
};
const emptyIndicators = (): MacroIndicator[] => definitions.map(({ id, path }) => ({ id, value: null, unit: "percent", observedDate: null, period: null, sourceUrl: `https://www.cbr.ru${path}` }));

export const parseCbrIndicators = (html: string): MacroData => {
    const $ = load(html);
    const warnings: string[] = [];
    const indicators = emptyIndicators().map((item, index) => {
        const definition = definitions[index];
        const blocks = $(".main-indicator").filter((_, node) => clean($(node).find(".main-indicator_sub").text()) === definition.label);
        if (blocks.length !== 1) {
            warnings.push(`${definition.label}: структура источника не подтверждена.`);
            return item;
        }
        const block = blocks.first();
        const text = clean(block.find(".main-indicator_value").text());
        const match = text.match(/^(-?\d+(?:[,.]\d+)?)\s*%$/);
        const value = match ? Number(match[1].replace(",", ".")) : NaN;
        const periodText = clean(block.find(".main-indicator_text").text()).toLowerCase();
        const observedDate = item.id === "inflation" ? null : isoDate(periodText);
        const month = periodText.match(/^([а-яё]+) (\d{4})$/);
        const monthIndex = month ? months.indexOf(month[1]) : -1;
        const period = item.id === "inflation" && monthIndex >= 0 ? `${month![2]}-${String(monthIndex + 1).padStart(2, "0")}` : null;
        if (!Number.isFinite(value) || value < -100 || value > 1000 || (!period && !observedDate)) {
            warnings.push(`${definition.label}: значение или период публикации не подтверждены.`);
            return item;
        }
        return { ...item, value, period, observedDate };
    });
    return { indicators, fetchedAt: new Date().toISOString(), status: warnings.length ? "partial" : "complete", warnings };
};

export class CbrMacroService {
    private cached?: MacroData;
    private pending?: Promise<MacroData>;
    private expires = 0;
    constructor(private readonly fetchHtml: () => Promise<string> = async () => {
        const response = await axios.get<string>("https://www.cbr.ru/", {
            headers: { Accept: "text/html", Authorization: undefined, Cookie: undefined },
            timeout: 15_000, maxContentLength: 2_097_152, maxRedirects: 0,
            proxy: false, responseType: "text",
        });
        return response.data;
    }) {}

    getOverview(): Promise<MacroData> {
        if (this.cached && this.expires > Date.now()) {return Promise.resolve(this.cached);}
        if (this.pending) {return this.pending;}
        this.pending = this.fetchHtml().then((html) => {
            const result = parseCbrIndicators(html);
            if (result.status === "complete") {this.cached = result; this.expires = Date.now() + 10 * 60_000;}
            return result;
        }).catch((): MacroData => ({
            indicators: emptyIndicators(), fetchedAt: new Date().toISOString(), status: "partial",
            warnings: ["Не удалось загрузить официальные показатели Банка России. Повторите обновление позднее; значения не подменены нулями."],
        })).finally(() => {this.pending = undefined;});
        return this.pending;
    }
}
