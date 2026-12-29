# -*- coding: utf-8 -*-
"""PR #11 的回归：UP 主置顶评论（upper.top / top_replies）要补进来、按 rpid 去重。

用本地 bili-duty 的 venv 跑（需要 bilibili_api / mcp 依赖）：
    C:\\Users\\Administrator\\.dsh\\bili-duty\\.venv\\Scripts\\python.exe tests\\置顶评论.py
不联网，全部用假的评论响应。
"""
import asyncio
import importlib.util
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
MOD = ROOT / 'vendor' / 'bilibili-mcp' / 'mcp_server.py'
spec = importlib.util.spec_from_file_location('mcp_server_pinned_test', MOD)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def c(rpid, text, user='别人', like=1, subs=()):
    return {'rpid': rpid, 'member': {'uname': user}, 'content': {'message': text},
            'like': like, 'rcount': len(subs), 'ctime': 100, 'replies': list(subs)}


class FakeVideo:
    def __init__(self, **kw): pass
    async def get_info(self): return {'aid': 12345, 'title': 't'}


async def run(responses, num=30):
    calls = []
    async def fake_get_comments(**kw):
        calls.append(kw)
        i = kw['page_index'] - 1
        return responses[i] if i < len(responses) else {'replies': []}
    async def nosleep(*a, **k): pass
    with patch.object(m.video, 'Video', FakeVideo), \
         patch.object(m, 'get_cred', lambda: object()), \
         patch.object(m.comment, 'get_comments', fake_get_comments), \
         patch.object(m.asyncio, 'sleep', nosleep):
        out = await m.bili_comments('BV1xx', num=num)
    return json.loads(out), calls


class 置顶评论(unittest.TestCase):
    def test_pinned_from_upper_top_and_top_replies_only_once(self):
        sub = [{'member': {'uname': '楼中楼'}, 'content': {'message': '回复置顶'}, 'like': 2}]
        pinned = c(100, '置顶评论', 'UP主', like=99, subs=sub)
        normal1, normal2 = c(101, '普通1'), c(102, '普通2')
        resp = {'upper': {'top': pinned}, 'top_replies': [pinned],
                'replies': [pinned, normal1, normal2]}
        out, calls = asyncio.run(run([resp]))
        self.assertEqual(out['count'], 3, out)
        ids = [x['rpid'] for x in out['comments']]
        self.assertEqual(ids, [100, 101, 102], '置顶只算一次，且在普通评论前')
        self.assertTrue(out['comments'][0].get('pinned'))
        self.assertEqual(out['comments'][0]['top_replies'][0]['user'], '楼中楼')
        self.assertEqual(out['comments'][0]['top_replies'][0]['content'], '回复置顶')
        self.assertEqual(len(calls), 2, '第二页为空才停；第一页后不会因为置顶提前截断')

    def test_num_caps_total_including_pinned(self):
        pinned = c(100, '置顶', 'UP主')
        resp = {'upper': {'top': pinned}, 'replies': [c(101, 'a'), c(102, 'b')]}
        out, _ = asyncio.run(run([resp], num=2))
        self.assertEqual(out['count'], 2)
        self.assertEqual([x['rpid'] for x in out['comments']], [100, 101])

    def test_pinned_when_replies_empty(self):
        pinned = c(100, '置顶', 'UP主')
        out, _ = asyncio.run(run([{'upper': {'top': pinned}, 'replies': []}]))
        self.assertEqual(out['count'], 1)
        self.assertTrue(out['comments'][0]['pinned'])

    def test_no_pinned_still_normal(self):
        out, _ = asyncio.run(run([{'replies': [c(101, 'a'), c(102, 'b')]}]))
        self.assertEqual([x['rpid'] for x in out['comments']], [101, 102])
        self.assertNotIn('pinned', out['comments'][0])


if __name__ == '__main__':
    unittest.main(verbosity=2)
