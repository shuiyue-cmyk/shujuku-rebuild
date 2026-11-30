
export interface UIComponent_ACU {
  render(): string;

  mount($container: JQuery<HTMLElement>): void;

  unmount(): void;

  update(data?: any): void;
}
