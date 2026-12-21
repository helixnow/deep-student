import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { ScreenPosition } from '@/components/layout';
import { registerBackHandler, BACK_PRIORITY } from '@/platform/navigation/backHandlers';
import { isBackHostActive } from '@/platform/navigation/backTarget';
import { isEditableElement } from '@/hooks/useKeyboardHeight';
import { hasDirtySettings, useSettingsShellStore } from '@/stores/settingsShellStore';
import { useSettingsPreferenceSave } from './settingsPreferences';
import type { SystemConfig } from './types';
import type { SettingsRightPanelType } from './hookDepsTypes';

/**
 * 移动端 Settings 外壳状态：三屏滑动位置、右侧面板类型、两级导航与返回链。
 *
 * 这些状态只描述移动端外壳（哪一屏、返回到哪里），不承载任何分区数据，
 * 因此从 Settings.tsx 下沉到这里。右面板返回使用调用方提供的统一分区清理链。
 * 桌面端仍会实例化本 hook，但 isSmallScreen=false 时不注册返回键。
 */
export function useSettingsMobileShell({
  isSmallScreen,
  embeddedInWorkbench = false,
  isActive,
  activeTab,
  handleSave,
  config,
  loading,
  configLoadedRef,
  onBack,
}: {
  isSmallScreen: boolean;
  embeddedInWorkbench?: boolean;
  isActive: boolean;
  activeTab: string;
  handleSave: (silent?: boolean, changedKeys?: ReadonlySet<string>) => Promise<void>;
  config?: SystemConfig;
  loading: boolean;
  configLoadedRef: MutableRefObject<boolean>;
  onBack: () => void;
}) {
  // 移动端三屏布局状态
  const [screenPosition, setScreenPosition] = useState<ScreenPosition>('center');
  // 右侧面板类型：用于统一管理移动端右侧滑动面板内容
  const [rightPanelType, setRightPanelType] = useState<SettingsRightPanelType>('none');
  // P0-1 移动端两级导航：分区列表态（iOS 式分组列表 + 搜索） / 分区内容态
  const [mobileNavView, setMobileNavView] = useState<'sections' | 'content'>(isSmallScreen ? 'sections' : 'content');
  // 宽屏直接展示分区。缩回小屏时继续编辑同一分区，不要卸载到目录。
  useLayoutEffect(() => {
    if (!isSmallScreen) setMobileNavView('content');
  }, [isSmallScreen]);
  const [mobileSearchQuery, setMobileSearchQuery] = useState('');
  // P1-6 移动端 API 配置页两级导航：供应商列表 → 供应商详情
  const [mobileVendorDetailOpen, setMobileVendorDetailOpen] = useState(false);

  // P0-1：移动端分区导航改为分组列表（chip rail 已移除）。
  // 切换分区时收起 API 配置页的供应商详情，保证再次进入时回到列表态；
  // 若外部侧栏/存储同步切走 activeTab，也同步切入内容态以免滞留空白/列表态。
  const prevActiveTabRef = useRef(activeTab);
  useEffect(() => {
    setMobileVendorDetailOpen(false);
    if (prevActiveTabRef.current !== activeTab) {
      prevActiveTabRef.current = activeTab;
      if (isSmallScreen && !loading) {
        setMobileNavView('content');
      }
    }
  }, [activeTab, isSmallScreen, loading]);

  const closeRightPanel = useCallback(() => {
    setRightPanelType('none');
    setScreenPosition('center');
  }, []);

  const mobileRootRef = useRef<HTMLDivElement>(null);
  const [confirmBack, setConfirmBack] = useState<'sections' | (() => void) | null>(null);
  const { flush, needsSave, status } = useSettingsPreferenceSave(
    !loading && configLoadedRef.current ? config : undefined,
    handleSave,
  );
  const exitRequest = useRef<symbol | null>(null);
  const retryExit = useRef<(() => void) | null>(null);

  // 旋转时草稿和放弃确认仍属当前分区。已提交的写入可完成，但不替新视图执行旧的退出。
  useLayoutEffect(() => {
    setConfirmBack(null);
  }, [activeTab, mobileNavView, screenPosition, isActive]);
  useLayoutEffect(() => () => {
    exitRequest.current = null;
    retryExit.current = null;
  }, [activeTab, mobileNavView, screenPosition, isSmallScreen, isActive]);

  const saveAndExit = useCallback((leave: () => void) => {
    if (!isActive || exitRequest.current) return;
    retryExit.current = null;
    if (!needsSave()) {
      leave();
      return;
    }
    const request = Symbol();
    exitRequest.current = request;
    void flush().then(ok => {
      if (exitRequest.current !== request) return;
      exitRequest.current = null;
      if (!ok) retryExit.current = leave;
      else if (!needsSave()) leave();
    });
  }, [isActive, flush, needsSave]);

  const handleBack = useCallback(() => saveAndExit(onBack), [saveAndExit, onBack]);

  useLayoutEffect(() => {
    if (embeddedInWorkbench || isSmallScreen || !isActive) return;
    const beforeStandaloneExit = (leave: () => void) => {
      if (hasDirtySettings()) setConfirmBack(() => leave);
      else saveAndExit(leave);
    };
    useSettingsShellStore.setState({ beforeStandaloneExit });
    return () => {
      if (useSettingsShellStore.getState().beforeStandaloneExit === beforeStandaloneExit) {
        useSettingsShellStore.setState({ beforeStandaloneExit: null });
      }
    };
  }, [embeddedInWorkbench, isSmallScreen, isActive, saveAndExit]);

  const decideBack = (discard: boolean) => {
    setConfirmBack(null);
    if (!discard) return;
    if (confirmBack === 'sections') {
      if (isSmallScreen) setMobileNavView('sections');
    } else if (confirmBack) saveAndExit(confirmBack);
  };

  const retrySave = () => {
    if (retryExit.current) saveAndExit(retryExit.current);
    else if (isSmallScreen && mobileNavView === 'sections') handleBack();
    else void flush();
  };

  const backFromContent = useCallback(() => {
    if (activeTab === 'apis' && mobileVendorDetailOpen) {
      setMobileVendorDetailOpen(false);
      return;
    }
    if (hasDirtySettings()) {
      setConfirmBack('sections');
      return;
    }
    // 数字框、域名列表等在 blur 时才提交或规范化。硬件返回不会自动移焦。
    const focus = document.activeElement;
    if (focus instanceof HTMLElement && mobileRootRef.current?.contains(focus) && isEditableElement(focus)) {
      focus.blur();
    }
    setMobileNavView('sections');
  }, [activeTab, mobileVendorDetailOpen]);

  const clearDirectorySearch = useCallback(() => {
    if (!mobileSearchQuery) return false;
    setMobileSearchQuery('');
    const input = mobileRootRef.current?.querySelector<HTMLElement>('[data-settings-search]');
    input?.scrollIntoView({ block: 'nearest' });
    return true;
  }, [mobileSearchQuery]);

  const handleMobileHeaderBack = useCallback((dismissRightPanel: () => void) => {
    if (!isActive || !isSmallScreen) return;
    if (screenPosition === 'right') dismissRightPanel();
    else if (screenPosition === 'left') setScreenPosition('center');
    else if (mobileNavView === 'content') backFromContent();
    else if (!clearDirectorySearch()) handleBack();
  }, [isActive, isSmallScreen, screenPosition, mobileNavView, backFromContent, clearDirectorySearch, handleBack]);

  // 设置是普通保活页面。键盘、弹层和左右侧屏先处理，干净的目录直接交给页栈。
  useLayoutEffect(() => {
    if (!isSmallScreen || !isActive) return;
    return registerBackHandler(() => {
      if (mobileRootRef.current && !isBackHostActive(mobileRootRef.current)) return false;
      if (screenPosition !== 'center') return false;
      if (mobileNavView === 'content') backFromContent();
      else if (clearDirectorySearch()) return true;
      else if (exitRequest.current || needsSave()) handleBack();
      else return false;
      return true;
    }, BACK_PRIORITY.view);
  }, [isSmallScreen, isActive, screenPosition, mobileNavView, backFromContent, clearDirectorySearch, needsSave, handleBack]);

  return {
    screenPosition,
    setScreenPosition,
    rightPanelType,
    setRightPanelType,
    mobileNavView,
    setMobileNavView,
    mobileSearchQuery,
    setMobileSearchQuery,
    mobileVendorDetailOpen,
    setMobileVendorDetailOpen,
    closeRightPanel,
    mobileRootRef,
    confirmBack,
    decideBack,
    retrySave,
    saveStatus: status,
    savePreferences: flush,
    handleMobileHeaderBack,
    handleBack,
  };
}
