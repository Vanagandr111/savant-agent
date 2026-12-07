import pathlib

p = pathlib.Path('/etc/apache2/sites-available/savant.subagent.bond.conf')
s = p.read_text()
if '/docs/api/' not in s:
    anchor = '    Alias /updates/ /var/www/savant-updates/\n    <Directory /var/www/savant-updates>\n        Options -Indexes\n        Require all granted\n    </Directory>'
    assert anchor in s, 'anchor missing'
    add = anchor + '''

    Alias /docs/api/ /var/www/subagent-bond/public/docs/api/
    <Directory /var/www/subagent-bond/public/docs/api>
        Options -Indexes
        Require all granted
        Header set Access-Control-Allow-Origin "*"
    </Directory>'''
    s = s.replace(anchor, add, 1)
    p.write_text(s)
    print('docs/api alias added')
else:
    print('already present')
