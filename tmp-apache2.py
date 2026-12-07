import pathlib

p = pathlib.Path('/etc/apache2/sites-available/savant.subagent.bond.conf')
s = p.read_text()
if 'ProxyPass /docs/api/ !' not in s:
    anchor = '    ProxyPass /updates/ !\n'
    assert anchor in s, 'anchor missing'
    s = s.replace(anchor, anchor + '    ProxyPass /docs/api/ !\n', 1)
    p.write_text(s)
    print('proxypass exception added')
else:
    print('already present')
