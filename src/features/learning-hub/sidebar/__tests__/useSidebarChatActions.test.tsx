import { renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { expect, it, vi } from 'vitest';
import { useSidebarReferenceToChat } from '../useSidebarChatActions';

const ports = vi.hoisted(() => ({
  getBreadcrumbs: vi.fn(),
  getResourceLocation: vi.fn(),
  ensureSession: vi.fn(),
  navigate: vi.fn(),
  setActiveSpace: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  folderApi: { getBreadcrumbs: ports.getBreadcrumbs },
  pathApi: { getResourceLocation: ports.getResourceLocation },
}));
vi.mock('@/features/chat', () => ({
  ensureActiveChatSession: ports.ensureSession,
  requestChatSessionNavigation: ports.navigate,
}));
vi.mock('@/stores/studySpaceStore', () => ({
  useStudySpaceStore: {
    getState: () => ({
      activeSpaceId: 'space-a',
      groupsById: { 'space-a': {}, 'space-b': {} },
      getStudySpace: (id: string) => ({ rootFolderId: `root-${id}` }),
      setActiveSpace: ports.setActiveSpace,
    }),
  },
}));

it('navigates to the session for a library image in a different Study Space', async () => {
  ports.getResourceLocation.mockResolvedValue({ folderId: 'folder-photos' });
  ports.getBreadcrumbs.mockResolvedValue({ ok: true, value: [{ id: 'root-space-b' }, { id: 'folder-photos' }] });
  ports.ensureSession.mockResolvedValue('session-b');
  const injectToChat = vi.fn().mockResolvedValue({ success: true });
  const { result } = renderHook(() => useSidebarReferenceToChat({
    injectToChat, onReferenceToChat: undefined, t: ((key: string) => key) as TFunction,
  }));

  expect(await result.current({
    type: 'resource',
    resource: { id: 'file_photo', title: 'photo.jpg', type: 'file', previewType: 'image', updatedAt: 0 },
  })).toBe(true);
  expect(ports.ensureSession).toHaveBeenCalledWith({ groupId: 'space-b' });
  expect(injectToChat).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-b', sourceId: 'file_photo' }));
  expect(ports.setActiveSpace).toHaveBeenCalledWith('space-b');
  expect(ports.navigate).toHaveBeenCalledWith('session-b');
});
