// Browser-only host adapter. The production view, session store and Tutor are bundled unchanged.
function create(parent: HTMLElement, tag: string, options: any = {}): HTMLElement {
  if (typeof options === "string") options = { cls: options };
  const el = document.createElement(tag);
  if (options.cls) el.className = Array.isArray(options.cls) ? options.cls.join(" ") : options.cls;
  if (options.text !== undefined) el.textContent = options.text;
  for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, String(value));
  for (const key of ["type", "value", "href"]) if (options[key] !== undefined) (el as any)[key] = options[key];
  parent.appendChild(el); return el;
}
Object.assign(HTMLElement.prototype, {
  empty(this: HTMLElement) { this.replaceChildren(); },
  createEl(this: HTMLElement, tag: string, options: any) { return create(this, tag, options); },
  createDiv(this: HTMLElement, options: any) { return create(this, "div", options); },
  createSpan(this: HTMLElement, options: any) { return create(this, "span", options); },
  addClass(this: HTMLElement, ...names: string[]) { this.classList.add(...names); },
  removeClass(this: HTMLElement, ...names: string[]) { this.classList.remove(...names); },
  setText(this: HTMLElement, text: string) { this.textContent = text; },
  setCssStyles(this: HTMLElement, styles: any) { Object.assign(this.style, styles); },
  setCssProps(this: HTMLElement, props: Record<string, string>) { for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value); },
});
export class Component {
  children: Component[] = [];
  cleanup: (() => void)[] = [];
  register(cb: () => void) { this.cleanup.push(cb); }
  registerDomEvent(el: EventTarget, type: string, cb: EventListener) { el.addEventListener(type, cb); this.register(() => el.removeEventListener(type, cb)); }
  addChild<T extends Component>(child: T): T { this.children.push(child); return child; }
  removeChild<T extends Component>(child: T): T { this.children = this.children.filter(c => c !== child); child.unload(); return child; }
  unload() { for (const cb of this.cleanup) cb(); for (const child of this.children) child.unload(); this.children = []; }
}
export class ItemView extends Component {
  app: any; contentEl: HTMLElement;
  constructor(public leaf: any) { super(); this.app = leaf.app; this.contentEl = leaf.contentEl; }
  async setState() {}
}
export class TFile {
  extension = "md"; basename: string; parent: { path: string };
  constructor(public path: string) { this.basename = path.split("/").pop()!.replace(/\.md$/, ""); this.parent = { path: path.split("/").slice(0, -1).join("/") }; }
}
export class TFolder {}
export class WorkspaceLeaf {}
export class App {}
export class PluginSettingTab {
  containerEl = create(document.createElement("div"), "div", { cls: "vertical-tab-content" });
  constructor(public app: any, public plugin: any) {}
}
class TextComponent {
  inputEl: HTMLInputElement | HTMLTextAreaElement;
  constructor(parent: HTMLElement, textarea = false) { this.inputEl = create(parent, textarea ? "textarea" : "input") as any; }
  setValue(value: string) { this.inputEl.value = value; return this; }
  setPlaceholder(value: string) { this.inputEl.placeholder = value; return this; }
  onChange(callback: (value: string) => void) { this.inputEl.oninput = () => callback(this.inputEl.value); return this; }
}
class ButtonComponent {
  buttonEl: HTMLButtonElement;
  constructor(parent: HTMLElement) { this.buttonEl = create(parent, "button") as HTMLButtonElement; }
  setButtonText(text: string) { this.buttonEl.textContent = text; return this; }
  setDisabled(value: boolean) { this.buttonEl.disabled = value; return this; }
  setIcon(icon: string) { setIcon(this.buttonEl, icon); return this; }
  setTooltip(text: string) { this.buttonEl.setAttribute("aria-label", text); return this; }
  onClick(callback: () => void) { this.buttonEl.onclick = callback; return this; }
}
export class DropdownComponent {
  selectEl: HTMLSelectElement;
  constructor(parent: HTMLElement) { this.selectEl = create(parent, "select") as HTMLSelectElement; }
  addOption(value: string, label: string) { this.selectEl.add(new Option(label, value)); return this; }
  setValue(value: string) { this.selectEl.value = value; return this; }
  onChange(callback: (value: string) => void) { this.selectEl.onchange = () => callback(this.selectEl.value); return this; }
}
class ToggleComponent {
  toggleEl: HTMLInputElement;
  constructor(parent: HTMLElement) { this.toggleEl = create(parent, "input", { type: "checkbox" }) as HTMLInputElement; }
  setValue(value: boolean) { this.toggleEl.checked = value; return this; }
  onChange(callback: (value: boolean) => void) { this.toggleEl.onchange = () => callback(this.toggleEl.checked); return this; }
}
class SliderComponent {
  sliderEl: HTMLInputElement;
  constructor(parent: HTMLElement) { this.sliderEl = create(parent, "input", { type: "range" }) as HTMLInputElement; }
  setLimits(min: number, max: number, step: number) { Object.assign(this.sliderEl, { min, max, step }); return this; }
  setValue(value: number) { this.sliderEl.value = String(value); return this; }
  setDynamicTooltip() { return this; }
  onChange(callback: (value: number) => void) { this.sliderEl.oninput = () => callback(Number(this.sliderEl.value)); return this; }
}
export class Setting {
  settingEl: HTMLElement; infoEl: HTMLElement; nameEl: HTMLElement; descEl: HTMLElement; controlEl: HTMLElement;
  constructor(parent: HTMLElement) {
    this.settingEl = create(parent, "div", { cls: "setting-item" });
    this.infoEl = create(this.settingEl, "div", { cls: "setting-item-info" });
    this.nameEl = create(this.infoEl, "div", { cls: "setting-item-name" });
    this.descEl = create(this.infoEl, "div", { cls: "setting-item-description" });
    this.controlEl = create(this.settingEl, "div", { cls: "setting-item-control" });
  }
  setName(text: string) { this.nameEl.textContent = text; return this; }
  setDesc(text: string) { this.descEl.textContent = text; return this; }
  addText(build: (component: TextComponent) => void) { build(new TextComponent(this.controlEl)); return this; }
  addTextArea(build: (component: TextComponent) => void) { build(new TextComponent(this.controlEl, true)); return this; }
  addButton(build: (component: ButtonComponent) => void) { build(new ButtonComponent(this.controlEl)); return this; }
  addExtraButton(build: (component: ButtonComponent) => void) { return this.addButton(build); }
  addDropdown(build: (component: DropdownComponent) => void) { build(new DropdownComponent(this.controlEl)); return this; }
  addToggle(build: (component: ToggleComponent) => void) { build(new ToggleComponent(this.controlEl)); return this; }
  addSlider(build: (component: SliderComponent) => void) { build(new SliderComponent(this.controlEl)); return this; }
}
export const Platform = { isMobile: true };
export const setIcon = (el: HTMLElement, icon: string) => {
  const paths: Record<string, string> = { history: "◷", plus: "+", "more-horizontal": "···" };
  el.textContent = paths[icon] ?? "·";
};
export const normalizePath = (path: string) => path.replace(/\\/g, "/");
export const requestUrl = async (request: any) => {
  const mock = (window as any).mockEndpoint;
  if (!mock) throw new Error("Unexpected network request");
  return mock(request);
};
export class Notice {
  static messages: string[] = [];
  constructor(text: string) { Notice.messages.push(text); }
  hide() {}
}
export const MarkdownRenderer = { async render(_app: any, text: string, el: HTMLElement) { el.textContent = text; el.style.whiteSpace = "pre-wrap"; } };
export class Modal {
  contentEl: any; containerEl: HTMLElement;
  constructor(public app: any) {
    this.containerEl = document.createElement("div"); this.containerEl.className = "modal-container";
    this.contentEl = create(this.containerEl, "div", { cls: "modal", attr: { role: "dialog" } });
  }
  setTitle(text: string) { create(this.contentEl, "h3", { text }); return this; }
  open() { document.body.appendChild(this.containerEl); (this as any).onOpen?.(); }
  close() { this.onClose(); this.containerEl.remove(); }
  onClose() {}
}
export class AbstractInputSuggest<T> {
  private list?: HTMLElement;
  constructor(public app: any, field: HTMLInputElement) {
    const draw = () => {
      this.close();
      const values: T[] = (this as any).getSuggestions(field.value);
      if (!values.length) return;
      this.list = create(document.body, "div", { cls: "suggestions" });
      for (const value of values) {
        const button = create(this.list, "button", { cls: "suggestion-item" });
        (this as any).renderSuggestion(value, button);
        button.onclick = () => (this as any).selectSuggestion(value);
      }
    };
    field.addEventListener("focus", draw);
    field.addEventListener("input", draw);
  }
  close() { this.list?.remove(); }
}
export class FuzzySuggestModal<T> extends Modal {
  placeholder = "";
  setPlaceholder(text: string) { this.placeholder = text; }
  onOpen() {
    const field = create(this.contentEl, "input", { attr: { "aria-label": this.placeholder, placeholder: this.placeholder } }) as HTMLInputElement;
    const list = create(this.contentEl, "div");
    const draw = () => {
      list.replaceChildren();
      for (const item of (this as any).getItems().filter((item: T) => (this as any).getItemText(item).includes(field.value))) {
        const button = create(list, "button", { cls: "suggestion-item", text: (this as any).getItemText(item) });
        button.onclick = () => { this.close(); (this as any).onChooseItem(item); };
      }
    };
    field.oninput = draw; draw();
  }
}
export class Menu {
  items: any[] = [];
  addSeparator() {}
  addItem(build: (item: any) => void) {
    const item: any = { title: "", disabled: false, setTitle(t: string) { this.title = t; return this; }, setIcon() { return this; }, setDisabled(value: boolean) { this.disabled = value; return this; }, onClick(fn: any) { this.action = fn; return this; } };
    build(item); this.items.push(item); return this;
  }
  showAtMouseEvent() {
    const menu = create(document.body, "div", { cls: "menu", attr: { role: "menu" } });
    for (const item of this.items) {
      const button = create(menu, "button", { text: item.title, attr: { role: "menuitem" } }) as HTMLButtonElement;
      button.disabled = item.disabled;
      button.onclick = () => { menu.remove(); item.action(); };
    }
  }
}

export class Plugin {
  constructor(public app: any, public manifest: any) {}
}
export const debounce = (fn: () => void) => Object.assign(fn, { cancel() {} });
export const requireApiVersion = () => false;
