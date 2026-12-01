#!/usr/bin/env python3
"""Architecture diagram of the Delivery 4 prototype, in the style of the course guides.

Uses diagramlib.py from the course repository (EngAndres/ud-public, guidelines/diagrams),
unchanged. Outputs next to this file:
  prototype-aws.drawio  (editable in draw.io / diagrams.net)
  prototype-aws.svg
  prototype-aws.pdf     (vector, embedded in the report; rendered with headless Chrome or Edge)

Usage:  python build_prototype_diagram.py
"""
import os
import shutil
import subprocess

from diagramlib import Diagram

HERE = os.path.dirname(os.path.abspath(__file__))
KEY = 'prototype-aws'
LEGEND = ('Solid arrow: call or data write   |   Dashed arrow: trigger, async event or failure path   |   '
          'Numbered circles match the Flow list')


def build():
    d = Diagram('Delivery 4 prototype: Book Accommodation + Payment (AWS services on Floci)', 1440, 0)

    # Containers
    d.group('floci', 'Floci local AWS emulator  -  http://localhost:4566, account 000000000000, us-east-1',
            235, 44, 1185, 600, stroke='#8C4FFF', right=True, tcolor='#5A30B5')
    d.group('stack', 'Stack AirbnbBookingSliceStack  (CDK TypeScript -> CloudFormation, 28 resources)',
            250, 72, 880, 558, stroke='#7D8998')

    # Request path
    d.node('client', 'Test client', ['client/demo.ts', 'Node.js 22 (fetch)', 'Idempotency-Key header'],
           30, 120, h=90, cat='ext')
    d.node('apigw', 'API Gateway (REST)', ['stage dev', 'POST /reservations', 'GET /reservations/{id}'],
           275, 117, h=96, cat='net')
    d.node('book', 'Lambda: booking-api', ['Node.js 22, 256 MB, 10 s', 'idempotency + date holds', 'answers 202 / 409'],
           560, 117, h=96, cat='compute')
    d.node('ddb', 'DynamoDB (6 tables)', ['listings, calendar', 'reservations', 'idempotency (TTL 24 h)',
                                          'payments, ledger'],
           900, 110, w=200, h=110, cat='db')

    # Queue and worker
    d.node('sqs', 'SQS FIFO queue', ['payment-requests.fifo', 'group = reservationId', 'visibility 90 s'],
           560, 300, h=90, cat='integ')
    d.node('dlq', 'SQS FIFO DLQ', ['payment-requests-dlq', 'after 3 receives, 14 d'],
           275, 307, cat='integ')
    d.node('worker', 'Lambda: payment-worker', ['Node.js 22, 256 MB, 15 s', 'batch 5, partial failures',
                                                'charge, ledger, compensate'],
           560, 480, h=96, cat='compute')
    d.node('gw', 'Payment gateway', ['simulated in code', 'tok_visa / declined / flaky', 'outside the system'],
           30, 483, h=90, cat='ext')

    # Cross-cutting resources of the stack
    d.node('logs', 'CloudWatch Logs', ['/aws/lambda/airbnb-*', 'retention 7 days'], 900, 307, w=200, cat='mgmt')
    d.node('iam', 'IAM roles (2)', ['one role per function', 'CDK grant* (least privilege)'],
           900, 490, w=200, cat='sec')

    # IaC (outside the application stack, inside Floci)
    d.node('cfn', 'CloudFormation', ['creates and updates', 'AirbnbBookingSliceStack', 'change sets, outputs'],
           1180, 117, w=210, h=96, cat='mgmt')
    d.node('boot', 'CDKToolkit stack', ['S3 asset bucket (Lambda zips)', 'ECR repo, 5 IAM roles', 'SSM bootstrap version'],
           1180, 300, w=210, h=96, cat='storage')
    d.node('cdk', 'cdklocal deploy', ['npx cdklocal bootstrap', 'npx cdklocal deploy', '(setup.sh)'],
           1180, 480, w=210, h=96, cat='ext')

    # Edges: request path
    d.edge('client', 'r', 'apigw', 'l', 'HTTPS')
    d.edge('apigw', 'r', 'book', 'l', 'AWS_PROXY')
    d.edge('book', 'r', 'ddb', 'l', 'TransactWriteItems', do=0.4)
    d.edge('book', 'b', 'sqs', 't', 'SendMessage')
    d.edge('sqs', 'l', 'dlq', 'r', 'after 3 receives', dashed=True)
    d.edge('sqs', 'b', 'worker', 't', 'event source mapping', dashed=True)
    d.edge('worker', 'l', 'gw', 'r', 'charge (idempotency key)')
    d.edge('worker', 'r', 'ddb', 'l', 'outcome + ledger', so=0.3, do=0.85,
           via=[(790, 509), (790, 203)], lseg=1)
    d.edge('iam', 'l', 'worker', 'r', 'assumed by', dashed=True, so=0.5, do=0.75, via=[(840, 528), (840, 552)], lseg=0)

    # Edges: infrastructure as code
    d.edge('cdk', 't', 'boot', 'b', 'upload assets', dashed=True)
    d.edge('boot', 't', 'cfn', 'b', 'template + zips', dashed=True)
    d.edge('cfn', 'l', 'ddb', 'r', 'creates', dashed=True, do=0.4)

    for nid, n in (('client', 1), ('apigw', 2), ('book', 3), ('ddb', 4), ('sqs', 5), ('worker', 6),
                   ('gw', 7), ('dlq', 8), ('cdk', 9)):
        d.badge(nid, n)

    for n, s in [
        (1, 'The client sends POST /reservations with an Idempotency-Key header (and later polls GET /reservations/{id}).'),
        (2, 'API Gateway (REST, stage dev) forwards the request to booking-api with the AWS_PROXY integration.'),
        (3, 'booking-api checks the key, reads the listing and freezes the price (1.07 multiplier, integer COP).'),
        (4, 'One DynamoDB transaction writes one calendar item per night, the reservation and the idempotency record; '
            'a taken night cancels it (409).'),
        (5, 'booking-api sends PaymentRequested to the FIFO queue (group = reservation, dedup = key hash) and answers 202.'),
        (6, 'The event source mapping delivers a batch to payment-worker, which claims the payment (one per reservation).'),
        (7, 'The worker charges the simulated gateway with a fixed idempotency key; then one transaction writes '
            'CONFIRMED + ledger or PAYMENT_FAILED + released nights.'),
        (8, 'A transient gateway error returns only that message (partial batch failure); after 3 receives it moves to the DLQ.'),
        (9, 'Everything inside the grey box is created by CloudFormation from the CDK TypeScript app; '
            'cdklocal uploads the Lambda bundles to the CDKToolkit asset bucket.'),
    ]:
        d.step(n, s)

    steps_y = 700
    d.text(24, 30, d.name, size=17, bold=True)
    d.text(24, steps_y - 22, LEGEND, size=11, color='#607D8B')
    d.add_steps_panel(steps_y)
    d.h = steps_y + 22 + 19 * len(d.legend_steps) + 24
    for ext, data in (('drawio', d.drawio()), ('svg', d.svg())):
        with open(os.path.join(HERE, f'{KEY}.{ext}'), 'w', encoding='utf-8') as f:
            f.write(data)
    export_pdf(d.w, d.h)
    print('built', KEY, d.w, d.h)


def export_pdf(w, h):
    """SVG -> vector PDF of exactly the canvas size, with a headless Chromium browser."""
    browsers = [shutil.which('chrome'), shutil.which('msedge'),
                r'C:\Program Files\Google\Chrome\Application\chrome.exe',
                r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
                '/usr/bin/google-chrome', '/usr/bin/chromium']
    browser = next((b for b in browsers if b and os.path.exists(b)), None)
    if not browser:
        print('no Chrome/Edge found: only .drawio and .svg were written')
        return
    html_path = os.path.join(HERE, f'{KEY}.print.html')
    with open(html_path, 'w', encoding='utf-8') as f:
        f.write(f'<!doctype html><html><head><meta charset="utf-8"><style>'
                f'@page {{ size: {w}px {h}px; margin: 0 }} html, body {{ margin: 0 }}'
                f'img {{ display: block; width: {w}px; height: {h}px }}</style></head>'
                f'<body><img src="{KEY}.svg"></body></html>')
    pdf_path = os.path.join(HERE, f'{KEY}.pdf')
    subprocess.run([browser, '--headless=new', '--disable-gpu', '--no-pdf-header-footer',
                    f'--print-to-pdf={pdf_path}', 'file:///' + html_path.replace('\\', '/')],
                   check=True, capture_output=True, timeout=120)
    os.remove(html_path)


if __name__ == '__main__':
    build()
