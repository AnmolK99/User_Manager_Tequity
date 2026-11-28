import { ValidationError } from './errors.js';
export const OBJECT_TYPES = ['Customer', 'Contact'];
/** The only fields in scope (brief, "Requirements and scale"). */
export const ALLOWED_FIELDS = {
    Customer: ['name', 'status', 'owner'],
    Contact: ['fullName', 'phone', 'email', 'city', 'owner', 'customer'],
};
/**
 * Contact -> Customer lookup. The portal stores the customer's portal id.
 * Salesforce stores the customer's Salesforce id. Translated in records.ts.
 */
export const LOOKUP_FIELD = 'customer';
export function isObjectType(value) {
    return typeof value === 'string' && OBJECT_TYPES.includes(value);
}
/** Checks a changedFields object: known field names only, string or null values. */
export function validateFields(objectType, fields) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        throw new ValidationError('changedFields must be an object');
    }
    const entries = Object.entries(fields);
    if (entries.length === 0)
        throw new ValidationError('changedFields is empty');
    const out = {};
    for (const [field, value] of entries) {
        if (!ALLOWED_FIELDS[objectType].includes(field)) {
            throw new ValidationError(`field "${field}" is not allowed on ${objectType}`);
        }
        if (value !== null && typeof value !== 'string') {
            throw new ValidationError(`field "${field}" must be a string or null`);
        }
        out[field] = value;
    }
    return out;
}
