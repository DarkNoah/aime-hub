import { type } from '@orpc/contract';
import { z } from 'zod';
import { procedure } from './base.js';
import {
  usageQuerySchema,
  usageRecordsQuerySchema,
  type UsageCalendar,
  type UsageUserOption,
  type UsageSummary,
  type UsageRecordPage,
} from '../usage.js';

export const usageContract = {
  searchUsers: procedure
    .route({
      method: 'GET',
      path: '/admin/usage/users',
      inputStructure: 'detailed',
    })
    .input(
      z.object({
        query: z.object({
          search: z.string().trim().max(200),
          page: z.coerce.number().int().nonnegative().default(0),
        }),
      }),
    )
    .output(type<{ users: UsageUserOption[]; hasMore: boolean }>()),
  summary: procedure
    .route({ method: 'GET', path: '/admin/usage', inputStructure: 'detailed' })
    .input(z.object({ query: usageQuerySchema }))
    .output(type<UsageSummary>()),
  calendar: procedure
    .route({
      method: 'GET',
      path: '/admin/usage/calendar',
      inputStructure: 'detailed',
    })
    .input(z.object({ query: usageQuerySchema }))
    .output(type<UsageCalendar>()),
  records: procedure
    .route({
      method: 'GET',
      path: '/admin/usage/records',
      inputStructure: 'detailed',
    })
    .input(z.object({ query: usageRecordsQuerySchema }))
    .output(type<UsageRecordPage>()),
};
