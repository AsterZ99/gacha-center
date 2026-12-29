// P9/P10：生产运行时加载的官方插件包（来自独立 gacha-center-plugins 仓库）。
//
// core 只依赖“发布版本的包”，不在本仓库复制插件实现；主题资源由包内 assets 通过
// /api/v1/plugin-assets/<pluginId>/... 提供。
import type { GamePluginModule } from '@gacha-center/plugin-sdk';
import { pluginModule as pluginModule0 } from '@gacha-center/plugin-arknights';
import { pluginModule as pluginModule1 } from '@gacha-center/plugin-azur-lane';
import { pluginModule as pluginModule2 } from '@gacha-center/plugin-ba';
import { pluginModule as pluginModule3 } from '@gacha-center/plugin-bandori';
import { pluginModule as pluginModule4 } from '@gacha-center/plugin-bh2';
import { pluginModule as pluginModule5 } from '@gacha-center/plugin-bh3';
import { pluginModule as pluginModule6 } from '@gacha-center/plugin-bjhl';
import { pluginModule as pluginModule7 } from '@gacha-center/plugin-browndust2';
import { pluginModule as pluginModule8 } from '@gacha-center/plugin-bstar';
import { pluginModule as pluginModule9 } from '@gacha-center/plugin-crashfever';
import { pluginModule as pluginModule10 } from '@gacha-center/plugin-cytq';
import { pluginModule as pluginModule11 } from '@gacha-center/plugin-czn';
import { pluginModule as pluginModule12 } from '@gacha-center/plugin-ddlezj';
import { pluginModule as pluginModule13 } from '@gacha-center/plugin-deresute';
import { pluginModule as pluginModule14 } from '@gacha-center/plugin-endfield';
import { pluginModule as pluginModule15 } from '@gacha-center/plugin-fgo';
import { pluginModule as pluginModule16 } from '@gacha-center/plugin-gachaparty';
import { pluginModule as pluginModule17 } from '@gacha-center/plugin-gakumas';
import { pluginModule as pluginModule18 } from '@gacha-center/plugin-gbf';
import { genshinPluginModule as pluginModule19 } from '@gacha-center/plugin-genshin';
import { pluginModule as pluginModule20 } from '@gacha-center/plugin-gf2';
import { pluginModule as pluginModule21 } from '@gacha-center/plugin-gwdz';
import { pluginModule as pluginModule22 } from '@gacha-center/plugin-hlr';
import { pluginModule as pluginModule23 } from '@gacha-center/plugin-hsr';
import { pluginModule as pluginModule24 } from '@gacha-center/plugin-kancolle';
import { pluginModule as pluginModule25 } from '@gacha-center/plugin-kedr';
import { pluginModule as pluginModule26 } from '@gacha-center/plugin-millisita';
import { pluginModule as pluginModule27 } from '@gacha-center/plugin-nikki4';
import { pluginModule as pluginModule28 } from '@gacha-center/plugin-nte';
import { pluginModule as pluginModule29 } from '@gacha-center/plugin-ournotes';
import { pluginModule as pluginModule30 } from '@gacha-center/plugin-p5x';
import { pluginModule as pluginModule31 } from '@gacha-center/plugin-pcr';
import { pluginModule as pluginModule32 } from '@gacha-center/plugin-pengpeng';
import { pluginModule as pluginModule33 } from '@gacha-center/plugin-pjsk';
import { pluginModule as pluginModule34 } from '@gacha-center/plugin-r1999';
import { pluginModule as pluginModule35 } from '@gacha-center/plugin-reso';
import { pluginModule as pluginModule36 } from '@gacha-center/plugin-shanison';
import { pluginModule as pluginModule37 } from '@gacha-center/plugin-shinycolors';
import { pluginModule as pluginModule38 } from '@gacha-center/plugin-silver-palace';
import { pluginModule as pluginModule39 } from '@gacha-center/plugin-stellasora';
import { pluginModule as pluginModule40 } from '@gacha-center/plugin-tof';
import { pluginModule as pluginModule41 } from '@gacha-center/plugin-uma';
import { pluginModule as pluginModule42 } from '@gacha-center/plugin-wd';
import { pluginModule as pluginModule43 } from '@gacha-center/plugin-wqmt';
import { pluginModule as pluginModule44 } from '@gacha-center/plugin-wuhuamixin';
import { wuwaPluginModule as pluginModule45 } from '@gacha-center/plugin-wuwa';
import { pluginModule as pluginModule46 } from '@gacha-center/plugin-wxnn';
import { pluginModule as pluginModule47 } from '@gacha-center/plugin-yslz';
import { pluginModule as pluginModule48 } from '@gacha-center/plugin-yys';
import { pluginModule as pluginModule49 } from '@gacha-center/plugin-zspms';
import { pluginModule as pluginModule50 } from '@gacha-center/plugin-zzz';

export const OFFICIAL_PLUGIN_MODULES: readonly GamePluginModule[] = [
  pluginModule0,
  pluginModule1,
  pluginModule2,
  pluginModule3,
  pluginModule4,
  pluginModule5,
  pluginModule6,
  pluginModule7,
  pluginModule8,
  pluginModule9,
  pluginModule10,
  pluginModule11,
  pluginModule12,
  pluginModule13,
  pluginModule14,
  pluginModule15,
  pluginModule16,
  pluginModule17,
  pluginModule18,
  pluginModule19,
  pluginModule20,
  pluginModule21,
  pluginModule22,
  pluginModule23,
  pluginModule24,
  pluginModule25,
  pluginModule26,
  pluginModule27,
  pluginModule28,
  pluginModule29,
  pluginModule30,
  pluginModule31,
  pluginModule32,
  pluginModule33,
  pluginModule34,
  pluginModule35,
  pluginModule36,
  pluginModule37,
  pluginModule38,
  pluginModule39,
  pluginModule40,
  pluginModule41,
  pluginModule42,
  pluginModule43,
  pluginModule44,
  pluginModule45,
  pluginModule46,
  pluginModule47,
  pluginModule48,
  pluginModule49,
  pluginModule50,
];

export interface OfficialPluginPackage {
  pluginId: string;
  packageName: string;
}

/** 插件资源包：与包内 package.json 的 gachaCenter.assetsDir 约定一致。 */
export const OFFICIAL_PLUGIN_PACKAGES: readonly OfficialPluginPackage[] = [
  { pluginId: 'arknights', packageName: '@gacha-center/plugin-arknights' },
  { pluginId: 'azur-lane', packageName: '@gacha-center/plugin-azur-lane' },
  { pluginId: 'ba', packageName: '@gacha-center/plugin-ba' },
  { pluginId: 'bandori', packageName: '@gacha-center/plugin-bandori' },
  { pluginId: 'bh2', packageName: '@gacha-center/plugin-bh2' },
  { pluginId: 'bh3', packageName: '@gacha-center/plugin-bh3' },
  { pluginId: 'bjhl', packageName: '@gacha-center/plugin-bjhl' },
  { pluginId: 'browndust2', packageName: '@gacha-center/plugin-browndust2' },
  { pluginId: 'bstar', packageName: '@gacha-center/plugin-bstar' },
  { pluginId: 'crashfever', packageName: '@gacha-center/plugin-crashfever' },
  { pluginId: 'cytq', packageName: '@gacha-center/plugin-cytq' },
  { pluginId: 'czn', packageName: '@gacha-center/plugin-czn' },
  { pluginId: 'ddlezj', packageName: '@gacha-center/plugin-ddlezj' },
  { pluginId: 'deresute', packageName: '@gacha-center/plugin-deresute' },
  { pluginId: 'endfield', packageName: '@gacha-center/plugin-endfield' },
  { pluginId: 'fgo', packageName: '@gacha-center/plugin-fgo' },
  { pluginId: 'gachaparty', packageName: '@gacha-center/plugin-gachaparty' },
  { pluginId: 'gakumas', packageName: '@gacha-center/plugin-gakumas' },
  { pluginId: 'gbf', packageName: '@gacha-center/plugin-gbf' },
  { pluginId: 'genshin', packageName: '@gacha-center/plugin-genshin' },
  { pluginId: 'gf2', packageName: '@gacha-center/plugin-gf2' },
  { pluginId: 'gwdz', packageName: '@gacha-center/plugin-gwdz' },
  { pluginId: 'hlr', packageName: '@gacha-center/plugin-hlr' },
  { pluginId: 'hsr', packageName: '@gacha-center/plugin-hsr' },
  { pluginId: 'kancolle', packageName: '@gacha-center/plugin-kancolle' },
  { pluginId: 'kedr', packageName: '@gacha-center/plugin-kedr' },
  { pluginId: 'millisita', packageName: '@gacha-center/plugin-millisita' },
  { pluginId: 'nikki4', packageName: '@gacha-center/plugin-nikki4' },
  { pluginId: 'nte', packageName: '@gacha-center/plugin-nte' },
  { pluginId: 'ournotes', packageName: '@gacha-center/plugin-ournotes' },
  { pluginId: 'p5x', packageName: '@gacha-center/plugin-p5x' },
  { pluginId: 'pcr', packageName: '@gacha-center/plugin-pcr' },
  { pluginId: 'pengpeng', packageName: '@gacha-center/plugin-pengpeng' },
  { pluginId: 'pjsk', packageName: '@gacha-center/plugin-pjsk' },
  { pluginId: 'r1999', packageName: '@gacha-center/plugin-r1999' },
  { pluginId: 'reso', packageName: '@gacha-center/plugin-reso' },
  { pluginId: 'shanison', packageName: '@gacha-center/plugin-shanison' },
  { pluginId: 'shinycolors', packageName: '@gacha-center/plugin-shinycolors' },
  { pluginId: 'silver-palace', packageName: '@gacha-center/plugin-silver-palace' },
  { pluginId: 'stellasora', packageName: '@gacha-center/plugin-stellasora' },
  { pluginId: 'tof', packageName: '@gacha-center/plugin-tof' },
  { pluginId: 'uma', packageName: '@gacha-center/plugin-uma' },
  { pluginId: 'wd', packageName: '@gacha-center/plugin-wd' },
  { pluginId: 'wqmt', packageName: '@gacha-center/plugin-wqmt' },
  { pluginId: 'wuhuamixin', packageName: '@gacha-center/plugin-wuhuamixin' },
  { pluginId: 'wuwa', packageName: '@gacha-center/plugin-wuwa' },
  { pluginId: 'wxnn', packageName: '@gacha-center/plugin-wxnn' },
  { pluginId: 'yslz', packageName: '@gacha-center/plugin-yslz' },
  { pluginId: 'yys', packageName: '@gacha-center/plugin-yys' },
  { pluginId: 'zspms', packageName: '@gacha-center/plugin-zspms' },
  { pluginId: 'zzz', packageName: '@gacha-center/plugin-zzz' },
];
