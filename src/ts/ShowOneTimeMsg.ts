import { SettingKeys } from './setting/Settings'

/** 在这个 fork 里，不会自动弹出一次性的帮助信息。
 *
 * 保留这个模块和它的方法，是为了不修改所有调用它的地方，以减少合并上游更新时的冲突。
 * 也不会修改对应的设置项，所以已有的设置数据不受影响。 */
class ShowOneTimeMsg {
  /** 上游会用 msgBox 显示一次性的提示。这里不显示 */
  public show(settingKey: SettingKeys, msg: string, title?: string) {}

  /** 上游会用 msgBox 一次显示多条一次性的提示。这里不显示 */
  public showList(items: { key: SettingKeys; msg: string }[], title?: string) {}
}

const showOneTimeMsg = new ShowOneTimeMsg()
export { showOneTimeMsg }
