/**
 * 平台层导航策略（browser 插件与 Electron 外壳共用）。完整的 Rust 用例对照在
 * `host/plugins/browser/tests/policy.test.ts`（经插件的原导入路径转出）。
 */
import { describe, expect, it } from 'vitest';
import {
  classifyAddressSpace,
  classifyHostAddressSpace,
  classifyUrlAddressSpace,
  isForbiddenLocalGrantHost,
  isIpv4MappedLoopbackIp,
  isUnspecifiedIp,
} from '../index.ts';
import {
  allowNavigation,
  allowNavigationWithOptions,
  checkCrossAddressSpaceAccess,
  ipv6,
  isBlockedForAgent,
  matchesLocalAccessGrant,
  navigationDenyMessage,
  validateLocalAccessGrant,
} from '../navigation.ts';

describe('net-policy navigation', () => {
  it('top-level navigation: https anywhere, http only to loopback unless insecure http is allowed, no other schemes', () => {
    expect(allowNavigation('https://example.com/')).toBeNull();
    expect(allowNavigation('http://127.0.0.1:8080/')).toBeNull();
    expect(allowNavigation('http://localhost/')).toBeNull();
    expect(allowNavigation('http://example.com/')).toEqual({ type: 'NonLoopbackHttp' });
    expect(allowNavigationWithOptions('http://example.com/', true)).toBeNull();
    expect(allowNavigation('file:///etc/passwd')).toEqual({ type: 'ForbiddenScheme', scheme: 'file' });
    expect(allowNavigation('ftp://example.com/')).toEqual({ type: 'ForbiddenScheme', scheme: 'ftp' });
    expect(allowNavigation('not a url')).toEqual({ type: 'InvalidUrl' });
  });

  it('agent hard block: localhost names and internal address literals, never public hosts', () => {
    for (const url of ['http://localhost/', 'http://a.localhost./', 'http://10.0.0.1/', 'http://[fd00::1]/', 'http://169.254.169.254/', 'garbage']) {
      expect(isBlockedForAgent(url), url).toBe(true);
    }
    for (const url of ['https://example.com/', 'https://93.184.216.34/']) expect(isBlockedForAgent(url), url).toBe(false);
  });

  it('deny messages match Rust NavigationDenyReason Display', () => {
    expect(navigationDenyMessage({ type: 'NonLoopbackHttp' })).toBe('http navigation is limited to loopback hosts');
    expect(navigationDenyMessage({ type: 'ForbiddenScheme', scheme: 'data' })).toBe("scheme 'data' is not allowed for top-level navigation");
  });

  it('ipv6 helper requires exactly eight groups', () => {
    expect(ipv6([0, 0, 0, 0, 0, 0, 0, 1]).segments).toHaveLength(8);
    expect(() => ipv6([0, 1])).toThrow(/8 segments/);
  });

  it('RT-B1: classifies LNA address spaces and rejects unspecified or IPv4-mapped loopback hosts', () => {
    expect(classifyAddressSpace('127.0.0.1')).toBe('loopback');
    expect(classifyAddressSpace('::1')).toBe('loopback');
    expect(classifyAddressSpace('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyAddressSpace('10.0.0.1')).toBe('local');
    expect(classifyAddressSpace('192.168.1.1')).toBe('local');
    expect(classifyAddressSpace('0.0.0.0')).toBe('local');
    expect(classifyAddressSpace('::')).toBe('local');
    expect(classifyAddressSpace('::ffff:0.0.0.0')).toBe('local');
    expect(classifyAddressSpace('1.1.1.1')).toBe('public');
    expect(classifyAddressSpace('not-an-ip')).toBeNull();

    expect(classifyHostAddressSpace('localhost')).toBe('loopback');
    expect(classifyHostAddressSpace('10.1.2.3')).toBe('local');
    expect(classifyHostAddressSpace('example.com')).toBe('public');
    expect(classifyUrlAddressSpace('http://localhost:5173/app')).toBe('loopback');
    expect(classifyUrlAddressSpace('https://example.com/')).toBe('public');
    expect(classifyUrlAddressSpace('bad')).toBeNull();

    for (const host of ['0.0.0.0', '0.1.2.3', '::', '[::]', '::ffff:0.0.0.0', '[::ffff:0.0.0.0]']) {
      expect(isUnspecifiedIp(host), host).toBe(true);
      expect(isForbiddenLocalGrantHost(host), host).toBe(true);
    }
    for (const host of ['::ffff:127.0.0.1', '[::ffff:127.0.0.1]', '::ffff:7f00:1']) {
      expect(isIpv4MappedLoopbackIp(host), host).toBe(true);
      expect(isForbiddenLocalGrantHost(host), host).toBe(true);
    }
    expect(isForbiddenLocalGrantHost('127.0.0.1')).toBe(false);
    expect(isForbiddenLocalGrantHost('localhost')).toBe(false);
  });
});
