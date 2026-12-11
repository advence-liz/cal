if (!Object.fromEntries) {
  Object.defineProperty(Object, 'fromEntries', { configurable: true, writable: true, value(entries) {
    const result = {};
    for (const [key, value] of entries) Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
    return result;
  } });
}
if (!Object.hasOwn) Object.defineProperty(Object, 'hasOwn', { configurable: true, writable: true, value: (object, key) => Object.prototype.hasOwnProperty.call(object, key) });
if (!Element.prototype.replaceChildren) {
  Element.prototype.replaceChildren = function (...nodes) {
    while (this.firstChild) this.removeChild(this.firstChild);
    this.append(...nodes);
  };
}
