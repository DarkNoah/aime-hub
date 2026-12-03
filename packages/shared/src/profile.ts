import { z } from 'zod';

export const AVATAR_MAX_BYTES = 10 * 1024 * 1024;
export const AVATAR_SIZE = 512;
export const AVATAR_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export const PHONE_NUMBER_MAX_LENGTH = 64;
export const profileUserFields = {
  phoneNumber: {
    type: 'string',
    fieldName: 'phone_number',
    required: false,
    validator: {
      input: z
        .string()
        .trim()
        .max(PHONE_NUMBER_MAX_LENGTH)
        .nullable()
        .transform((value) => value || null),
    },
  },
} as const;
