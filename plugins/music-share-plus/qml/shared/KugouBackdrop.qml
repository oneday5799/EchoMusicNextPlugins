pragma ComponentBehavior: Bound
import QtQuick

/**
 * 酷狗同款模板的整幅前景素材。原版用 dataURL 内联图片并以 object-fit:cover 铺满，
 * 这里直接从包内加载：720×1146 的素材 1:1 铺满，液态玻璃的 783×1261 素材等比裁切。
 * 开启 mipmap 让模板网格里缩小到 100px 宽的缩略图不发毛。
 */
Image {
    anchors.fill: parent
    sourceSize: Qt.size(783, 1261)
    fillMode: Image.PreserveAspectCrop
    asynchronous: true
    cache: true
    mipmap: true
    smooth: true
}
