/** Ошибка плана монтажа: файл или таймлайн не позволяют выполнить выбранный путь. */
export class PlanError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
  }
}

/** Ошибка экспорта. Код стабилен, текст можно показать в интерфейсе. */
export class ExportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}
