export class CoordinationError extends Error {
  constructor(code, message) { super(message); this.name = 'CoordinationError'; this.code = code; }
}
