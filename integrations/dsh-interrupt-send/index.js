import { apply as applyHost } from './step-override.js'
export const name = 'dsh-interrupt-send'
export const inject = []
export function apply(ctx) { return applyHost(ctx) }
export default apply
