'use strict';

const L = require('./site-layout');
const guides = require('./guide-content');

const { esc } = L;
const path = '/cars/guides/';
const groups = { buy: 'Покупателям', sell: 'Продавцам' };
const currency = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 });

function tiles(items, root) {
  return `<div class="guide-grid">${items.map((item) => `
    <article class="guide-tile">
      <h3><a href="${root}cars/guides/${item.slug}/">${esc(item.title)}</a></h3>
      <p>${esc(item.intro)}</p>
    </article>`).join('')}
  </div>`;
}

function indexPage(site) {
  const root = '../../';
  const canonical = site + 'cars/guides/';
  const title = 'Гиды по покупке и продаже авто с пробегом';
  const description = 'Как осмотреть машину с пробегом, проверить отчёт, сравнить варианты в бюджете и подготовить автомобиль к оценке перед выкупом.';
  return L.head({
    root, siteUrl: site, title: title + ' | ' + L.BRAND, description, canonical,
    extraCss: ['assets/guides.css?v=1'],
    jsonLd: [L.breadcrumbsJsonLd(site, [{ name: 'Гиды', url: canonical }])]
  }) + L.header(root) + `
<main id="top">
  <section class="car-hero guide-hero dark">
    <div class="wrap">
      ${L.crumbs(root, [{ name: 'Гиды' }])}
      <h1>${title}</h1>
      <p class="car-sub">${description}</p>
    </div>
  </section>
  <section class="section">
    <div class="wrap guide-groups">
      ${Object.entries(groups).map(([group, label]) => `<section class="guide-group">
        <h2>${label}</h2>
        ${tiles(guides.filter((item) => item.group === group), root)}
      </section>`).join('')}
    </div>
  </section>
</main>` + L.footer(root);
}

function budgetCars(root, cars, budget) {
  const inStock = cars.filter((car) => car?.id != null && !car.demo && car.status === 'available' && car.price > 0 && car.price <= budget)
    .sort((a, b) => a.price - b.price).slice(0, 4);
  return `<section class="guide-stock">
    <h2>В продаже до ${esc(currency.format(budget))}</h2>
    ${inStock.length ? `<ul>${inStock.map((car) => `<li>
      <a href="${root}cars/${encodeURIComponent(car.id)}/"><span>${esc([car.make, car.model, car.year].join(' '))}</span>
      <strong>${esc(currency.format(car.price))}</strong></a>
    </li>`).join('')}</ul>` : '<p>Сейчас в этом бюджете нет машин в наличии. Посмотрите, что ещё есть в каталоге.</p>'}
  </section>`;
}

function articlePage(site, guide, cars) {
  const root = '../../../';
  const canonical = site + 'cars/guides/' + guide.slug + '/';
  const buying = guide.group === 'buy';
  const cta = buying
    ? { title: 'Выбираете машину?', text: 'Посмотрите цены, фотографии и характеристики. На карточке можно записаться на осмотр.', href: root + 'cars/', label: 'Смотреть машины' }
    : { title: 'Хотите узнать цену выкупа?', text: 'Расскажите о машине и приложите фотографии. Если предварительная оценка устроит, договоримся об осмотре.', href: root + '#sell', label: 'Получить оценку' };
  const related = guides.filter((item) => item.group === guide.group && item !== guide).slice(0, 3);
  return L.head({
    root, siteUrl: site, title: guide.title + ' | ' + L.BRAND, description: guide.intro, canonical,
    extraCss: ['assets/guides.css?v=1'],
    jsonLd: [
      { '@context': 'https://schema.org', '@type': 'Article', headline: guide.title,
        description: guide.intro, mainEntityOfPage: canonical, inLanguage: 'ru',
        author: { '@type': 'Organization', name: L.BRAND, url: site } },
      L.breadcrumbsJsonLd(site, [{ name: 'Гиды', url: site + 'cars/guides/' }, { name: guide.title, url: canonical }])
    ]
  }) + L.header(root) + `
<main id="top">
  <section class="car-hero guide-hero dark">
    <div class="wrap">
      ${L.crumbs(root, [{ name: 'Гиды', href: '../' }, { name: groups[guide.group] }])}
      <h1>${esc(guide.title)}</h1>
      <p class="car-sub">${esc(guide.intro)}</p>
    </div>
  </section>
  <section class="section">
    <div class="wrap guide-layout">
      <article class="prose guide-copy">
        ${guide.sections.map(([heading, paragraph]) => `<h2>${esc(heading)}</h2><p>${esc(paragraph)}</p>`).join('')}
        ${guide.sources ? `<p>${guide.sources.map(([label, url]) => `<a href="${esc(url)}">${esc(label)}</a>`).join(', ')}</p>` : ''}
      </article>
      <aside class="guide-aside">
        ${guide.budget ? budgetCars(root, cars, guide.budget) : ''}
        <div class="guide-tile guide-cta">
          <h2>${cta.title}</h2>
          <p>${cta.text}</p>
          <a class="btn btn-primary" href="${cta.href}">${cta.label}</a>
          ${guide.service ? `<a class="guide-service" href="${root}${guide.service}/">Условия выкупа авто не на ходу</a>` : ''}
        </div>
      </aside>
    </div>
  </section>
  <section class="section">
    <div class="wrap guide-group">
      <div class="guide-related"><h2>По теме</h2><a href="../">Все гиды</a></div>
      ${tiles(related, root)}
    </div>
  </section>
</main>` + L.footer(root);
}

module.exports = { path, guides, indexPage, articlePage };
