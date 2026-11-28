import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import Header from '../components/Header'
import SearchBar from '../components/SearchBar'
import { removalCounts } from '../lib/uad'
import AppList from '../components/AppList'
import { type AppInfo } from '../lib/AppList'
import { useAppList } from '../lib/AppListContext'
import { whiteoutManager } from '../lib/Whiteout'
import { Cli } from '../lib/Cli'
import SnackBar, { useSnackBar } from '../components/SnackBar'
import Fab from '../components/Fab'
import { runMutation } from '../lib/mutationLock'
import LoadError from '../components/LoadError'
import { usePageState } from '../hooks/usePageState'

export default function Restore() {
  const { t } = useTranslation()
  const { state: snackBarState, show: showSnackBar, hide: hideSnackBar } = useSnackBar()
  const appListManager = useAppList()
  const [apps, setApps] = useState<AppInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [fabVisible, setFabVisible] = useState(true)
  const [searchQuery, setSearchQuery] = usePageState('restore:query', '')
  const [selectedCategories, setSelectedCategories] = usePageState<string[]>('restore:filter', [])
  const [selected, setSelected] = usePageState('restore:selection', new Set<string>())

  useEffect(() => {
    appListManager.waitForReady().then(() => {
      setApps(appListManager.nukedAppList)
      setLoading(false)
    }).catch(() => {
      setLoadFailed(true)
      setLoading(false)
    })
  }, [appListManager])

  const handleFabVisibilityChange = useCallback((visible: boolean) => {
    setFabVisible(visible)
  }, [])

  const handleFabClick = useCallback(async () => {
    const started = await runMutation(async () => {
      const packages = [...selected]
      const currentApps = appListManager.nukedAppList
      let count = 0

      for (const app of currentApps) {
        const isSelected = packages.includes(app.packageName)

        if (isSelected) {
          appListManager.setRestore(app.packageName, true)
          count++
        }
      }

      if (count === 0) return
      showSnackBar(t('global.processing'), true, 60000)

      const ok = await appListManager.write()
      if (!ok) {
        showSnackBar(t('global.write_error'), false)
        setApps(appListManager.nukedAppList)
      } else {
        // clear here, the page may unmount before the lists refresh
        setSelected(prev => new Set([...prev].filter(pkg => !packages.includes(pkg))))
        // A failed nuke rolls the lists back on disk, so reload either way.
        await Cli.nuke(showSnackBar)
        await Promise.all([appListManager.refresh(), whiteoutManager.refresh()])
          .then(() => setApps(appListManager.nukedAppList))
          .catch(() => {
            setLoadFailed(true)
            showSnackBar(t('global.read_error'), false)
          })
      }
    })
    if (!started) showSnackBar(t('global.processing'), true, 3000)
  }, [appListManager, selected, setSelected, showSnackBar, t])

  const toggleSelected = (packageName: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (!next.delete(packageName)) next.add(packageName)
      return next
    })
  }

  // drop selections that left this list, such as apps that were just applied.
  // this lives here because the list unmounts when it is empty.
  useEffect(() => {
    if (loading) return
    setSelected(prev => {
      const listed = new Set(apps.map(app => app.packageName))
      const next = new Set([...prev].filter(pkg => listed.has(pkg)))
      return next.size === prev.size ? prev : next
    })
  }, [apps, loading, setSelected])

  const toggleCategory = (categoryId: string) => {
    setSelectedCategories(prev =>
      prev.includes(categoryId)
        ? prev.filter(id => id !== categoryId)
        : [...prev, categoryId]
    )
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <md-circular-progress indeterminate />
      </div>
    )
  }

  if (loadFailed) {
    return <LoadError />
  }

  if (apps.length === 0) {
    return (
      <div className="flex flex-col h-full -mb-18">
        <Header title={t('restore.title')} />
        <div className="flex-1 flex items-center justify-center">
          <div className="flex flex-col items-center gap-3">
            <md-icon class="text-on-surface-variant">
              delete_sweep
            </md-icon>
            <span className="text-on-surface-variant text-sm">{t('restore.empty')}</span>
          </div>
        </div>
        <SnackBar state={snackBarState} onHide={hideSnackBar} fabVisible={fabVisible} />
      </div>
    )
  }

  return (
    <>
      <Header
        title={t('restore.title')}
        bottomContent={
          <>
            <SearchBar
              value={searchQuery}
              onChange={setSearchQuery}
              filter={{ selected: selectedCategories, onToggle: toggleCategory, counts: removalCounts(apps) }}
            />
          </>
        }
      />
      <AppList
        selected={selected}
        onToggle={toggleSelected}
        apps={apps}
        searchQuery={searchQuery}
        selectedCategories={selectedCategories}
        emptyMessage={t('global.no_results')}
      />
      <Fab
        onClick={handleFabClick}
        icon="restore"
        label={t('restore.apply')}
        count={selected.size}
        variant="primary"
        onVisibilityChange={handleFabVisibilityChange}
      />
      <SnackBar state={snackBarState} onHide={hideSnackBar} fabVisible={fabVisible} />
    </>
  )
}
