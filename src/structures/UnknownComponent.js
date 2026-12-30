'use strict';

const BaseMessageComponent = require('./BaseMessageComponent');

/**
 * Fallback for component types that are not yet supported by this library.
 * Preserves the raw API payload so incoming messages from newer Discord
 * clients do not crash message parsing and can still be serialized back.
 */
class UnknownComponent extends BaseMessageComponent {
  /**
   * @param {Object} [data={}] Raw component payload
   */
  constructor(data = {}) {
    super({ type: BaseMessageComponent.resolveType(data.type) ?? data.type });
    if (this.type === undefined) this.type = data.type ?? null;

    this.setup(data);
  }

  /**
   * @returns {Object}
   */
  toJSON() {
    return { ...this.data };
  }
}

module.exports = UnknownComponent;
