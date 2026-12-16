pragma ComponentBehavior: Bound
import QtQuick

/**
 * 卡片模板的共同数据契约。entry.ts 把渲染数据发布到 ui.state，弹窗再逐项绑定到这里；
 * 所有模板都以它为根，根的 width / height 就是卡片画布的逻辑尺寸。
 */
Item {
    id: card

    property string name: '未知歌曲'
    property string artist: '未知歌手'
    property string album: ''
    property url coverUrl: ''
    /** 时长（秒），0 表示未知 */
    property int duration: 0
    /** 装饰性播放进度（0..1）；静态分享图固定取值 */
    property real progress: 0.42
    property string playedText: ''
    property string remainText: ''
    property string dateText: ''
    /** 卡片二维码的内容；为空时不画二维码 */
    property string qrUrl: ''
    /** 缩略图模式：二维码等细节改为示意图元，降低模板网格的实例化开销 */
    property bool thumbnail: false
    /**
     * 图层纹理的渲染倍率（每个逻辑像素占几个纹理像素）。开了 layer 的文字、图标靠它保持锐利：
     * 图层按这个倍率渲染，再被放大显示；导出前要设成导出倍率，否则图层先按 1 倍渲染再放大，
     * 边缘会发虚。模糊类图层与缩略图不需要，保持 1 即可。
     */
    property real textureScale: 1
}
