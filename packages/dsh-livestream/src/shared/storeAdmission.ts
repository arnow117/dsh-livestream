/** A store-bound message was rejected because its session authority is no longer current. */
export class StoreAdmissionRejected extends Error {
  constructor() { super('store admission unavailable; open a new session'); }
}
