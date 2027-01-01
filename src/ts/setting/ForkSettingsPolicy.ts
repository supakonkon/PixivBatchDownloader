import type { SettingKeys } from './Settings'

/** 本 fork 的日常用途是手动保存图片、自动保全画师。保留原表单及存储结构，仅隐藏不需要调整的设置。
 * 编号对应 OptionConfigs 的稳定 data-no；相关设置不从存储结构中删除。 */
export const forkHiddenOptionNos = new Set<number>([
  // 小説专用
  111, 33, 36, 67, 109, 108, 110, 68, 69, 70, 71, 72,
  // 固定的图片命名规则不需要这些额外的命名和目录选项
  34, 35, 37, 38, 40, 41, 42, 43, 115, 44, 46, 47, 48,
  // NAS 统一处理普通下载，不能切换成浏览器的另存为方式
  60,
  // 手动保存图片不生成额外的结果清单、元数据和说明文件
  30, 31, 73, 74,
  // 与日常保存无关的外观装饰
  99, 100,
])

/** 隐藏并固定的设置：必须使用 fork 的默认值，不允许旧存储、配置导入或标签页同步绕过。
 * 小説和纯外观设置只隐藏，不更改既有值。 */
export const forkFixedSettingKeys = new Set<SettingKeys>([
  'userSetName',
  'setNameRuleForEachPageType',
  'UseDifferentNameRuleIfWorkHasTagSwitch',
  'noFolderSwitch',
  'folderForMultiImageWorksSwitch',
  'r18Folder',
  'createFolderByTag',
  'createFolderByBookmarkTag',
  'noSerialNo',
  'noSerialNoForSingleImg',
  'noSerialNoForMultiImg',
  'setNoSerialNoForUgoira',
  'serialNoStart',
  'zeroPadding',
  'rememberTheLastSaveLocation',
  'autoExportResult',
  'exportIDList',
  'saveMetaType0',
  'saveMetaType1',
  'saveMetaType2',
  'saveMetaType3',
  'saveWorkDescription',
])
