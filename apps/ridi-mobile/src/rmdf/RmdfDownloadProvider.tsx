import { router, usePathname } from 'expo-router';
import { createContext, useContext, useEffect, useMemo, useState, type PropsWithChildren } from 'react';
import { Pressable, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { installRmdfNotificationHandlers } from './downloads';
import { formatBytes } from './tiles';
import { useLocalValue, useRmdfDownloadingTileIds, useRmdfQueueTable, useRmdfQueuedTileIds } from '@/tinybase/hooks';

const BANNER_TOP_OFFSET = 8;

// Distance from the top of the screen to the bottom edge of the global download
// banner, or 0 while it is hidden. Top-anchored UI uses it to stay clear of the banner.
const RmdfDownloadBannerInsetContext = createContext(0);

export function useRmdfDownloadBannerInset() {
  return useContext(RmdfDownloadBannerInsetContext);
}

export function RmdfDownloadProvider({ children }: PropsWithChildren) {
  const insets = useSafeAreaInsets();
  const active = useRmdfDownloads().active;
  const [bannerHeight, setBannerHeight] = useState(0);
  const bannerInset = active && bannerHeight > 0 ? insets.top + BANNER_TOP_OFFSET + bannerHeight : 0;

  useEffect(() => {
    const notificationSubscription = installRmdfNotificationHandlers();
    return () => notificationSubscription.remove();
  }, []);

  return (
    <RmdfDownloadBannerInsetContext.Provider value={bannerInset}>
      {children}
      <GlobalDownloadIndicator onHeightChange={setBannerHeight} />
    </RmdfDownloadBannerInsetContext.Provider>
  );
}

export function useRmdfDownloads() {
  const queue = useRmdfQueueTable();
  const queuedIds = useRmdfQueuedTileIds();
  const downloadingIds = useRmdfDownloadingTileIds();
  const warning = (useLocalValue('rmdf_download_warning') as string | undefined) ?? null;
  const lastSummary = (useLocalValue('rmdf_download_last_summary') as string | undefined) ?? null;

  return useMemo(() => {
    const activeRows = Object.values(queue).filter((row) => row.state === 'queued' || row.state === 'running');
    const remainingBytes = activeRows.reduce((sum, row) => sum + Number(row.expected_bytes ?? 0), 0);

    return {
      active: activeRows.length > 0,
      queuedIds,
      downloadingIds,
      remainingCount: activeRows.length,
      remainingBytes,
      warning,
      lastSummary,
    };
  }, [queue, queuedIds, downloadingIds, warning, lastSummary]);
}

function GlobalDownloadIndicator({ onHeightChange }: { onHeightChange: (height: number) => void }) {
  const insets = useSafeAreaInsets();
  const downloads = useRmdfDownloads();
  const pathname = usePathname();
  // The downloads screen shows its own progress line, so the banner is redundant there.
  if (!downloads.active || pathname === '/rmdf-download') return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Downloading map data. Open downloads."
      onPress={() => router.push('/rmdf-download' as never)}
      className="absolute left-3 right-3 z-50 rounded-2xl border border-primary/40 bg-card/95 px-4 py-3 shadow-lg"
      style={{ top: insets.top + BANNER_TOP_OFFSET }}
      onLayout={(event) => onHeightChange(event.nativeEvent.layout.height)}
    >
      <Text className="text-foreground text-sm font-bold">Downloading map data</Text>
      <Text className="text-muted text-xs">
        {downloads.remainingCount} tiles remaining · {formatBytes(downloads.remainingBytes)}
      </Text>
    </Pressable>
  );
}
