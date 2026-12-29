/**
 * `globalThis`, typed for one module's singleton. `next dev` reloads modules and a route may load its own copy, so a value the
 * whole process shares lives here. Name the key `__miasdr<Name>`.
 */
// eslint-disable-next-line no-restricted-syntax -- The one place that types globalThis; every singleton goes through it.
export const processGlobal = <T extends object>(): T => globalThis as unknown as T;
