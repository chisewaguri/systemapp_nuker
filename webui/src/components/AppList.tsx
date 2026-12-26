import { useState, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import type { AppInfo } from '../lib/AppList'
import { getUad, removalLevels } from '../lib/uad'
import { useIconObserver } from '../hooks/useIconObserver'
import AndroidSvg from '../assets/android.svg?react'
import AppInfoDialog from './dialog/AppInfoDialog'
import SegmentedList, { type SegmentedListItem } from './SegmentedList'

const removalColor = Object.fromEntries(removalLevels.map(level => [level.id, level.color]))

interface AppListProps {
  apps: AppInfo[]
  selected: Set<string>
  onToggle: (packageName: string) => void
  searchQuery: string
  selectedCategories: string[]
  emptyMessage: string
}

function AppIcon({ packageName }: { packageName: string }) {
  return (
    <div className="icon-container relative w-10 h-10 shrink-0">
      <div className="icon-loader absolute inset-0 flex items-center justify-center">
        <div className="w-5 h-5 border-2 border-on-surface-variant border-t-transparent rounded-full animate-spin" />
      </div>
      <img
        className="app-icon w-10 h-10 rounded-lg object-cover opacity-0 transition-opacity"
        data-package={packageName}
        alt=""
        draggable={false}
      />
      <div className="icon-fallback w-10 h-10 items-center justify-center bg-secondary-container rounded-lg" style={{ display: 'none' }}>
        <AndroidSvg className="w-6 h-6 fill-on-secondary-container" />
      </div>
    </div>
  )
}

export default function AppList({ apps, selected, onToggle, searchQuery, selectedCategories, emptyMessage }: AppListProps) {
  const [selectedApp, setSelectedApp] = useState<AppInfo | null>(null)
  const containerRef = useIconObserver()
  const { t } = useTranslation()

  const handleContextMenu = useCallback((app: AppInfo, e: React.MouseEvent) => {
    e.preventDefault()
    setSelectedApp(app)
  }, [])

  const handleDialogClose = useCallback(() => {
    setSelectedApp(null)
  }, [])

  const query = searchQuery.toLowerCase()
  const categorySet = selectedCategories.length > 0 ? new Set(selectedCategories) : null

  const listItems: SegmentedListItem[] = apps.map(app => {
    const matchesSearch =
      query === '' ||
      app.appLabel.toLowerCase().includes(query) ||
      app.packageName.toLowerCase().includes(query)

    const { removal } = getUad(app.packageName)
    const matchesCategory = categorySet === null || categorySet.has(removal)

    return {
      key: app.packageName,
      hidden: !(matchesSearch && matchesCategory),
      className: app.pending ? '!bg-surface-container-highest' : undefined,
      leadingContent: <AppIcon packageName={app.packageName} />,
      content: (
        <>
          <span className="text-on-surface truncate select-none">
            {app.appLabel}
          </span>
          <span className="text-outline text-sm truncate select-none">
            {app.packageName}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-on-surface-variant select-none">
            <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: removalColor[removal] }} />
            {t(`removal.${removal}`)}
          </span>
          {app.pending && (
            <span className="text-xs font-medium text-primary select-none">
              {t(app.nuked ? 'app_info.pending_restore' : 'app_info.pending_removal')}
            </span>
          )}
        </>
      ),
      trailingContent: (
        <md-checkbox
          aria-label={`${app.appLabel} (${app.packageName})`}
          touch-target="wrapper"
          checked={selected.has(app.packageName)}
          onChange={() => onToggle(app.packageName)}
        />
      ),
      onContextMenu: (e: React.MouseEvent) => handleContextMenu(app, e),
    }
  })

  return (
    <div ref={containerRef}>
      {listItems.some(item => !item.hidden)
        ? <SegmentedList items={listItems} />
        : <div className="flex items-center justify-center px-6 py-12 text-sm text-on-surface-variant text-center">{emptyMessage}</div>}
      <AppInfoDialog app={selectedApp} onClose={handleDialogClose} />
    </div>
  )
}
