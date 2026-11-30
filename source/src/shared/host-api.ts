
export interface IToastrAPI_ACU {
    info(message: string, title?: string, options?: Record<string, unknown>): JQuery<HTMLElement> | null;
    success(message: string, title?: string, options?: Record<string, unknown>): JQuery<HTMLElement> | null;
    warning(message: string, title?: string, options?: Record<string, unknown>): JQuery<HTMLElement> | null;
    error(message: string, title?: string, options?: Record<string, unknown>): JQuery<HTMLElement> | null;
    clear(toast?: JQuery<HTMLElement> | null, options?: Record<string, unknown>): void;
}

export interface SillyTavernACUExtensions {
    readonly Chat?: SillyTavern.ChatMessage[];
    readonly setChatMessages?: (messages: SillyTavern.ChatMessage[], options?: { refresh?: string; [key: string]: any }) => Promise<void>;
    readonly getWorldBooks?: () => Promise<string[]>;
    readonly this_chid?: number;
}

export interface ChatMessageACUExtensions {
    TavernDB_ACU_IsolatedData?: Record<string, any>;
    TavernDB_ACU_Identity?: string | Record<string, unknown>;
    TavernDB_ACU_IndependentData?: Record<string, any>;
    TavernDB_ACU_SummaryData?: Record<string, unknown>;
    TavernDB_ACU_Data?: Record<string, unknown>;
    TavernDB_ACU_ModifiedKeys?: string[];
    TavernDB_ACU_UpdateGroupKeys?: string[];
    _qrf_from_planning?: boolean;
    _qrf_plot_round_id?: string;
    qrf_plot_tasks?: Record<string, string>;
}

export type SillyTavernAPI_Type = typeof SillyTavern & SillyTavernACUExtensions;
export type TavernHelperAPI_Type = Window['TavernHelper'];
export type ACUMessage = SillyTavern.ChatMessage & ChatMessageACUExtensions;

export let SillyTavern_API_ACU: SillyTavernAPI_Type | undefined;
export let TavernHelper_API_ACU: TavernHelperAPI_Type | undefined;
export let jQuery_API_ACU: JQueryStatic | undefined;
export let toastr_API_ACU: IToastrAPI_ACU | undefined;

export function _set_SillyTavern_API_ACU(v: SillyTavernAPI_Type | undefined) { SillyTavern_API_ACU = v; }
export function _set_TavernHelper_API_ACU(v: TavernHelperAPI_Type | undefined) { TavernHelper_API_ACU = v; }
export function _set_jQuery_API_ACU(v: JQueryStatic | undefined) { jQuery_API_ACU = v; }
export function _set_toastr_API_ACU(v: IToastrAPI_ACU | undefined) { toastr_API_ACU = v; }
