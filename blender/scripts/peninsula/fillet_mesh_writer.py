"""三岔路口圆角视觉与碰撞配对写入器"""

from typing import Sequence

from .t_junction_fillets import FilletPatchPlan


def append_t_junction_fillet_meshes(
    bm_surface,
    bm_collision,
    plans: Sequence[FilletPatchPlan],
    slab_thickness: float = 0.18,
) -> int:
    """
    将圆角规划方案同步写入视觉与碰撞 BMesh：
    - 顶面三角形在视觉与碰撞网格严格一一配对，禁止吞错导致脱节
    - 视觉网格保持与既有地面沥青一致的 0.18m 标准板厚，外露立面统一交由混凝土路缘挡墙收边以根除纵向拉丝
    """
    if slab_thickness <= 0.0:
        raise ValueError(f"圆角板厚必须大于 0，当前为 {slab_thickness}")

    written = 0
    for plan in plans:
        ring = plan.ring
        n_ring = len(ring)
        if n_ring < 3 or not plan.triangles:
            raise ValueError(f"无效的圆角规划方案: {plan.junction_xy} {plan.road_ids}")

        surf_top = [bm_surface.verts.new(pt) for pt in ring]
        col_top = [bm_collision.verts.new(pt) for pt in ring]

        for i0, i1, i2 in plan.triangles:
            f_vis = bm_surface.faces.new((surf_top[i0], surf_top[i1], surf_top[i2]))
            f_vis.normal_update()
            if f_vis.normal.z < 0.0:
                f_vis.normal_flip()

            f_col = bm_collision.faces.new((col_top[i0], col_top[i1], col_top[i2]))
            f_col.normal_update()
            if f_col.normal.z < 0.0:
                f_col.normal_flip()

        bot_verts = [bm_surface.verts.new((pt[0], pt[1], pt[2] - slab_thickness)) for pt in ring]

        for i in range(n_ring):
            ni = (i + 1) % n_ring
            bm_surface.faces.new((surf_top[i], bot_verts[i], bot_verts[ni], surf_top[ni]))

        for i0, i1, i2 in plan.triangles:
            f_bot = bm_surface.faces.new((bot_verts[i0], bot_verts[i2], bot_verts[i1]))
            f_bot.normal_update()
            if f_bot.normal.z > 0.0:
                f_bot.normal_flip()

        written += 1
    return written
