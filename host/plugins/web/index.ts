import { definePlugin } from '../../kernel/core.ts';
import { HostWebService } from './service.ts';

export default definePlugin({
  meta: {
    id: 'dstu.web', platforms: ['desktop', 'mobile'],
    provides: ['web'],
  },
  inject: ['settings'],
  apply(ctx) {
    ctx.provide('web', new HostWebService(ctx.settings, () => ctx.get('http'),
      message => ctx.logger('web-search').warn(message)));
  },
});
