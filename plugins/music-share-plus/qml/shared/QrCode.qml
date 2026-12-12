pragma ComponentBehavior: Bound
import QtQuick
import "../vendor/qrcode.mjs" as Qr

/**
 * 二维码。内容用 qrcode-generator 在本地生成矩阵（纠错等级 L，与原版一致），
 * 深色模块按「行内连续段」合并成矩形绘制——全是矢量图元，导出放大后依然清晰。
 *
 * compact 为缩略图模式：只画三个定位角和几块示意模块。真实矩阵有几百个段，
 * 模板网格里 12 张缩略图同时实例化没有必要。
 * 矩阵外不另加静区：和原版一样由外层的白底块（padding）承担留白。
 */
Item {
    id: root

    property string text: ''
    property color color: '#000000'
    property bool compact: false

    /** { count, runs }；生成失败时 count 为 0，不绘制任何内容 */
    readonly property var matrix: {
        if (!root.text || root.compact)
            return { count: 0, runs: [] };
        try {
            const qr = Qr.qrcode(0, 'L');
            qr.addData(root.text);
            qr.make();
            const count = qr.getModuleCount();
            const runs = [];
            for (let r = 0; r < count; r++) {
                let start = -1;
                for (let c = 0; c <= count; c++) {
                    const dark = c < count && qr.isDark(r, c);
                    if (dark && start < 0)
                        start = c;
                    if (!dark && start >= 0) {
                        runs.push({ r: r, c: start, n: c - start });
                        start = -1;
                    }
                }
            }
            return { count: count, runs: runs };
        } catch (error) {
            console.warn('[music-share-plus] 二维码生成失败', error);
            return { count: 0, runs: [] };
        }
    }

    /** 单个模块的边长；缩略图按长链二维码的典型模块数（41）画示意图 */
    readonly property real cell: Math.min(width, height) / (root.compact ? 41 : Math.max(1, root.matrix.count))

    // 段的矩形。四周补一点重叠：相邻段在亚像素接缝处各自半透明，会留下比底色浅的细线
    component Run: Rectangle {
        property int row: 0
        property int col: 0
        property int span: 1

        x: col * root.cell - 0.35
        y: row * root.cell - 0.35
        width: span * root.cell + 0.7
        height: root.cell + 0.7
        color: root.color
        antialiasing: true
    }

    Repeater {
        model: root.compact ? [] : root.matrix.runs

        delegate: Run {
            required property var modelData

            row: modelData.r
            col: modelData.c
            span: modelData.n
        }
    }
    Repeater {
        // 三个定位角：左上、右上、左下（41 模块时右/下的起点是 34）
        model: root.compact ? [[0, 0], [34, 0], [0, 34]] : []

        delegate: Item {
            required property var modelData

            x: modelData[0] * root.cell
            y: modelData[1] * root.cell
            width: 7 * root.cell
            height: 7 * root.cell

            Rectangle {
                anchors.fill: parent
                color: root.color
                antialiasing: true
            }
            Rectangle {
                anchors.centerIn: parent
                width: 5 * root.cell
                height: 5 * root.cell
                color: '#ffffff'
                antialiasing: true
            }
            Rectangle {
                anchors.centerIn: parent
                width: 3 * root.cell
                height: 3 * root.cell
                color: root.color
                antialiasing: true
            }
        }
    }
    Repeater {
        // 示意数据模块 [行, 列, 连续个数]：固定图案，只为让缩略图看起来像一张带码的卡片
        model: root.compact ? [[1, 9, 3], [1, 14, 1], [2, 10, 1], [2, 12, 3], [3, 9, 2], [3, 13, 2], [4, 11, 1], [4, 15, 2], [5, 9, 3], [5, 13, 1], [9, 1, 2], [9, 5, 3], [10, 2, 3], [10, 6, 1], [11, 1, 1], [11, 4, 2], [12, 3, 3], [13, 1, 2], [13, 6, 2], [20, 9, 2], [20, 13, 1], [20, 16, 3], [22, 10, 3], [22, 14, 2], [24, 9, 1], [24, 12, 2], [24, 15, 3], [26, 10, 2], [26, 14, 3], [9, 20, 1], [9, 24, 3], [11, 21, 2], [11, 25, 1], [13, 20, 3], [13, 24, 2]] : []

        delegate: Run {
            required property var modelData

            row: modelData[0]
            col: modelData[1]
            span: modelData[2]
        }
    }
}
